--!nonstrict
-- Bar widget: one glyph + count per non-empty state, then today's spend.
--   threads waiting on you · running threads · finished, unreviewed threads ·
--   open PRs (red when checks fail) · $ today · a flask while Sonnet, Opus or Haiku
--   is in a server-side experiment (red, crossed out, once they all end)
-- Click opens the threads panel.

local status = noctalia.state.get("status")
local spend = noctalia.state.get("spend")
local experiment = noctalia.state.get("experiment")
local EXPERIMENT_FAMILIES = { "Sonnet", "Opus", "Haiku" }

local function count(list)
  return type(list) == "table" and #list or 0
end

local function plural(n, one, many)
  return `{n} {n == 1 and one or many}`
end

-- Puck's own mark: idle (nothing to show, or still loading) or offline (T3 unreachable).
local function mark(file)
  return ui.image({ path = "assets/" .. file, width = 14, height = 14 })
end

local function segment(glyph, n, color)
  return ui.row({ gap = 3, align = "center" }, {
    ui.glyph({ name = glyph, size = 13, color = color }),
    ui.label({ text = tostring(n), color = color }),
  })
end

local function render()
  local items = {}
  local tips = {}
  if type(status) ~= "table" then
    table.insert(items, mark("puck.svg"))
  elseif not status.ok then
    table.insert(items, mark("puck-offline.svg"))
    table.insert(tips, status.error)
  else
    local running, waiting, review = count(status.running), count(status.waiting), count(status.review)
    if waiting > 0 then
      table.insert(items, segment("hand-stop", waiting, "primary"))
      table.insert(tips, plural(waiting, "thread needs you", "threads need you"))
    end
    if running > 0 then
      table.insert(items, segment("loader-2", running, "on_surface"))
      table.insert(tips, plural(running, "thread running", "threads running"))
    end
    if review > 0 then
      table.insert(items, segment("inbox", review, "on_surface_variant"))
      table.insert(tips, plural(review, "thread to review", "threads to review"))
    end
    local prs = status.prs
    if type(prs) == "table" and prs.open > 0 then
      local color = prs.failing > 0 and "error" or (prs.pending > 0 and "on_surface_variant" or "on_surface")
      table.insert(items, segment("git-pull-request", prs.failing > 0 and prs.failing or prs.open, color))
      if prs.failing > 0 then
        table.insert(tips, `PR checks failing on {prs.failing} of {plural(prs.open, "PR", "PRs")}`)
      elseif prs.pending > 0 then
        table.insert(tips, `PR checks running on {prs.pending} of {plural(prs.open, "PR", "PRs")}`)
      else
        table.insert(tips, plural(prs.open, "open PR", "open PRs"))
      end
    end
  end
  if type(spend) == "number" and spend >= 0.5 then
    table.insert(items, ui.label({ text = string.format("$%.0f", spend), color = "on_surface_variant" }))
    table.insert(tips, string.format("$%.2f today", spend))
  end
  if #items == 0 then
    table.insert(items, mark("puck.svg"))
  end
  if #tips == 0 then
    table.insert(tips, "No agents running")
  end
  if type(experiment) == "table" then
    local seen, active = false, false
    for _, name in ipairs(EXPERIMENT_FAMILIES) do
      local entry = experiment[name]
      if type(entry) == "table" then
        seen = true
        if entry.active then
          active = true
          table.insert(tips, `{name} experiment`)
          if type(entry.extras) == "table" and #entry.extras > 0 then
            for _, line in ipairs(entry.extras) do table.insert(tips, "  " .. line) end
          else
            table.insert(tips, "  no extra settings")
          end
        else
          table.insert(tips, `{name} experiment ended`)
        end
      end
    end
    if seen then
      table.insert(items, ui.glyph({ name = active and "flask" or "flask-off", size = 13, color = active and "on_surface_variant" or "error" }))
    end
  end

  local container = barWidget.isVertical() and ui.column or ui.row
  barWidget.render(container({ gap = 8, align = "center" }, items))
  barWidget.setTooltip(table.concat(tips, "\n"))
end

noctalia.state.watch("status", function(value)
  status = value
  render()
end)

noctalia.state.watch("spend", function(value)
  spend = value
  render()
end)

noctalia.state.watch("experiment", function(value)
  experiment = value
  render()
end)

function update()
  noctalia.setUpdateInterval(60000)
  render()
end

function onClick()
  noctalia.togglePanel("axl47/puck:threads")
end
