--!nonstrict
-- Headless poller. Every 5 s it reads T3's thread snapshot and publishes a
-- summary as noctalia.state "status"; once a minute it asks `puck spend` for
-- today's spend and publishes it as "spend" (false when unknown, so a stale
-- figure never shows) and checks whether Sonnet, Opus or Haiku is in a server-side experiment
-- (see pollExperiment). The widget and panel only render.

local POLL_MS = 5000
local SPEND_EVERY = 12 -- polls between spend refreshes (one minute)

local home = noctalia.getenv("HOME") or ""
local configHome = noctalia.getenv("XDG_CONFIG_HOME") or (home .. "/.config")
local tokenPath = configHome .. "/puck/t3-token"
local runtimePath = home .. "/.t3/userdata/server-runtime.json"

-- Statuses T3 counts as an active run.
local ACTIVE = { queued = true, preparing = true, starting = true, running = true, waiting = true }
-- Finished runs that stay in the inbox until settled.
local FINISHED = { completed = true, failed = true, interrupted = true, cancelled = true }

local polls = 0
local inFlightSince = nil -- poll count when the pending request started
local STALL_POLLS = 6 -- a request with no answer after 30 s is abandoned

-- JSON nulls may decode to a sentinel; treat anything that isn't a string as absent.
local function present(v)
  return type(v) == "string" and v ~= ""
end

local function origin()
  local raw = noctalia.readFile(runtimePath)
  local runtime = raw and noctalia.json.decode(raw)
  if type(runtime) == "table" and present(runtime.origin) then
    return runtime.origin
  end
  return "http://127.0.0.1:3773"
end

local function projectNames(shell)
  local names = {}
  for _, p in ipairs(shell.projects or {}) do
    -- T3 files project-less threads under a placeholder project; show nothing for it.
    if p.title ~= "No project" then names[p.id] = p.title end
  end
  return names
end

-- Reduces T3's shell snapshot to what the bar shows. Running and review count
-- top-level threads only (a subagent's run is its parent's), but any thread
-- waiting on the user counts, and PRs count once each wherever they're linked.
local function summarize(shell)
  local names = projectNames(shell)
  local s = { running = {}, waiting = {}, review = {}, failing = {}, prs = { open = 0, failing = 0, pending = 0 } }
  local seenPrs = {}
  for _, t in ipairs(shell.threads or {}) do
    if not present(t.archivedAt) and not present(t.deletedAt) then
      local topLevel = not (type(t.lineage) == "table" and present(t.lineage.parentThreadId))
      local item = { title = t.title or "Untitled", project = names[t.projectId] or "" }
      if type(t.pendingRuntimeRequest) == "table" then
        table.insert(s.waiting, item)
      elseif topLevel and ACTIVE[t.status] then
        table.insert(s.running, item)
      elseif topLevel and FINISHED[t.status] and not present(t.settledAt) and not present(t.snoozedAt) then
        table.insert(s.review, item)
      end
      for _, pr in ipairs(t.pullRequests or {}) do
        local snap = pr.snapshot
        local key = tostring(pr.repository) .. "#" .. tostring(pr.number)
        if type(snap) == "table" and snap.state == "open" and not seenPrs[key] then
          seenPrs[key] = true
          s.prs.open += 1
          if snap.checksState == "failing" then
            s.prs.failing += 1
            table.insert(s.failing, { title = snap.title or ("#" .. tostring(pr.number)), project = pr.repository or "" })
          elseif snap.checksState == "pending" then
            s.prs.pending += 1
          end
        end
      end
    end
  end
  s.ok = true
  return s
end

local function pollThreads()
  if inFlightSince and polls - inFlightSince < STALL_POLLS then return end
  local token = noctalia.readFile(tokenPath)
  if not token then
    noctalia.state.set("status", { ok = false, error = "No T3 token at ~/.config/puck/t3-token" })
    return
  end
  local started = polls
  inFlightSince = started
  noctalia.http({
    url = origin() .. "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1",
    method = "GET",
    headers = {
      "Authorization: Bearer " .. noctalia.string.trim(token),
      "x-t3-orchestration-protocol: 2",
      "Accept: application/json",
    },
  }, function(res)
    if inFlightSince ~= started then return end -- abandoned as stalled; a newer request owns the state
    inFlightSince = nil
    if not res or not res.ok or res.status ~= 200 then
      local status = res and res.status or 0
      noctalia.state.set("status", { ok = false, error = status == 401 and "T3 rejected the token" or "T3 is not reachable" })
      return
    end
    local shell = noctalia.json.decode(res.body)
    if type(shell) == "table" then
      noctalia.state.set("status", summarize(shell))
    else
      noctalia.state.set("status", { ok = false, error = "T3 sent an unreadable reply" })
    end
  end)
end

-- Claude Code caches server-sent settings per model in ~/.claude.json. An entry
-- carrying `atis` pins that model to a server-side experiment; only pins that also
-- ship settings beyond BASELINE have changed behavior in replays (indexio's
-- claude/sonnet-experiment hook applies the same rule, keep the lists in step).
-- Publishes "experiment" keyed by family (Sonnet, Opus, Haiku) for each one seen
-- pinned this session: { active = true, extras = { "name: value", ... } } while
-- pinned, { active = false } once the pin goes away. An unreadable file (Claude
-- Code mid-write) leaves the last state alone.
local claudeConfigPath = home .. "/.claude.json"
local FAMILIES = { { "Sonnet", "claude-sonnet" }, { "Opus", "claude-opus" }, { "Haiku", "claude-haiku" } }
local BASELINE = {
  atis = true, cedar_basin = true, cedar_lagoon = true, heather_vale = true, per_turn_effort = true,
  silent_turn_reminder = true, tengu_lapis_anchor = true, tengu_luminous_whistle = true,
  tengu_heron_brook = true, original_games_guidance = true,
}
local VALUE_MAX = 40
local sawExperiment = {}

-- "name: value" for scalars (long strings cut), the bare name for anything else.
local function describe(name, value)
  local kind = type(value)
  if kind == "string" then
    return `{name}: {#value > VALUE_MAX and string.sub(value, 1, VALUE_MAX - 1) .. "…" or value}`
  elseif kind == "number" or kind == "boolean" then
    return `{name}: {value}`
  end
  return name
end

local function newestSlot(slots, prefix)
  local newest = nil
  for _, slot in pairs(slots) do
    if type(slot) == "table" and type(slot.model) == "string" and string.sub(slot.model, 1, #prefix) == prefix
      and type(slot.at) == "number" and type(slot.data) == "table" and (not newest or slot.at > newest.at) then
      newest = slot
    end
  end
  return newest
end

local function pollExperiment()
  local raw = noctalia.readFile(claudeConfigPath)
  local config = raw and noctalia.json.decode(raw)
  local slots = type(config) == "table" and config.clientDataCacheSlots
  if type(slots) ~= "table" then return end
  local state = {}
  for _, family in ipairs(FAMILIES) do
    local name = family[1]
    local newest = newestSlot(slots, family[2])
    if newest and present(newest.data.atis) then
      sawExperiment[name] = true
      local keys = {}
      for key in pairs(newest.data) do
        if not BASELINE[key] then table.insert(keys, key) end
      end
      table.sort(keys)
      local extras = {}
      for _, key in ipairs(keys) do table.insert(extras, describe(key, newest.data[key])) end
      state[name] = { active = true, extras = extras }
    elseif newest and sawExperiment[name] then
      state[name] = { active = false }
    end
  end
  if next(state) then noctalia.state.set("experiment", state) end
end

local function pollSpend()
  noctalia.runAsync({ "puck", "spend" }, function(result)
    local spend = result and result.exitCode == 0 and noctalia.json.decode(result.stdout or "")
    noctalia.state.set("spend", type(spend) == "table" and type(spend.usd) == "number" and spend.usd or false)
  end)
end

noctalia.setUpdateInterval(POLL_MS)

function update()
  if polls % SPEND_EVERY == 0 then
    pollSpend()
    pollExperiment()
  end
  polls += 1
  pollThreads()
end

-- `noctalia msg plugin axl47/puck:poller all refresh` forces an immediate poll.
function onIpc(event)
  if event == "refresh" then
    pollThreads()
    pollSpend()
    pollExperiment()
  end
end

update()
