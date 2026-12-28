/**
 * Turn-1 prompt compilation for one role.
 *
 * Injected skills/templates are clamped per item and in total; long ones become
 * one-line path index entries that point at the internal managed file.
 */

import {
  AUX_BUDGET_RESERVE,
  INDEX_SECTION_HEAD,
  INJECTED_SECTION_HEAD,
  INJECT_ITEM_MAX,
  INJECT_TOTAL_MAX,
  MCP_SECTION_HEAD,
  SECTION_SEP,
} from "./constants.mjs";

/** The path a subagent should read: the hosted copy first, external origin last. */
export function readablePath(item) {
  return item.managedPath || item.sourcePath || "";
}

export function indexLineFor(item) {
  const description = item.description || item.name;
  const id = item.id || "unassigned";
  const target = readablePath(item);
  if (item.kind === "template") {
    const locator = target
      ? `template · read ${target} when relevant · id=${id}`
      : `stored template · id=${id} — request from Lead or inspect extensions.json when relevant`;
    return `- [${item.name}]: ${description} (${locator})`;
  }
  const locator = target
    ? `read ${target} when relevant · id=${id}`
    : `stored ${item.kind} · id=${id} — request from Lead or inspect extensions.json when relevant`;
  return `- [${item.name}]: ${description} (${locator})`;
}

export function omittedLine(count) {
  return `- … (+${count} more entries omitted to stay within ${INJECT_TOTAL_MAX}-char Turn-1 budget)`;
}

/**
 * Fits as many whole lines as possible into `budget`. The caller appends one
 * grouped omission summary for any dropped rows, so the body itself stays
 * pure and the total compiled prompt remains strictly inside the cap.
 */
export function fitLinesWithin(lines, budget) {
  const full = lines.join("\n");
  if (full.length <= budget) return { body: full, kept: lines.length, omitted: 0 };
  for (let kept = lines.length - 1; kept > 0; kept -= 1) {
    const body = lines.slice(0, kept).join("\n");
    if (body.length <= budget) return { body, kept, omitted: lines.length - kept };
  }
  return { body: "", kept: 0, omitted: lines.length };
}

export function compileRoleExtensionsPrompt(extensionRegistry, role) {
  if (!extensionRegistry || typeof extensionRegistry.compileForRole !== "function") return "";
  try {
    return extensionRegistry.compileForRole(role)?.promptText || "";
  } catch {
    return "";
  }
}

export function compileForRole(items, role) {
  const target = role === "hephaestus" ? "hephaestus" : "oracle";
  const active = items.filter((item) => item.enabled && item.roles.includes(target));
  const mounted = active.filter((item) => item.kind === "skill" || item.kind === "template");
  const mcpNames = active.filter((item) => item.kind === "mcp").map((item) => item.name);

  const injectedBlocks = [];
  const indexLines = [];
  let injectedChars = 0;
  let injectedBodyChars = 0;
  // Cap injections first so path_index / MCP metadata always has room to breathe.
  const injectionCap = INJECT_TOTAL_MAX - AUX_BUDGET_RESERVE;

  for (const item of mounted) {
    if (item.mountMode === "path_index") {
      indexLines.push(indexLineFor(item));
      continue;
    }
    const content = String(item.content || "").trim();
    if (!content) continue;
    const header = `### ${item.name}\n`;
    const separator = injectedBlocks.length ? SECTION_SEP.length : 0;
    const remaining =
      injectionCap - INJECTED_SECTION_HEAD.length - injectedBodyChars - separator - header.length;
    if (remaining < 40) {
      // Budget exhausted: keep the rule discoverable instead of silently dropping it.
      indexLines.push(indexLineFor(item));
      continue;
    }
    const budget = Math.min(INJECT_ITEM_MAX, remaining);
    const clipped =
      content.length > budget ? `${content.slice(0, Math.max(0, budget - 1)).trimEnd()}…` : content;
    const block = `${header}${clipped}`;
    injectedBlocks.push(block);
    injectedBodyChars += separator + block.length;
    injectedChars += header.length + clipped.length + 2;
  }

  const injectedText = injectedBlocks.join(SECTION_SEP);
  const injectedSection = injectedBlocks.length ? `${INJECTED_SECTION_HEAD}${injectedText}` : "";
  const mcpLines = mcpNames.map((name) => `- ${name}`);
  const hasIndex = indexLines.length > 0;
  const hasMcp = mcpLines.length > 0;

  let indexBudget = 0;
  let mcpBudget = 0;
  if (hasIndex || hasMcp) {
    const available =
      INJECT_TOTAL_MAX - injectedSection.length - (injectedSection ? SECTION_SEP.length : 0);
    // Reserve room for one grouped omission summary line (plus its newline),
    // shared by both groups, so truncation never pushes the prompt over the cap.
    const noteReserve = omittedLine(indexLines.length + mcpLines.length).length + 1;
    if (hasIndex && hasMcp) {
      const fixed = INDEX_SECTION_HEAD.length + 1 + SECTION_SEP.length + MCP_SECTION_HEAD.length + 1;
      const bodyBudget = Math.max(0, available - fixed - noteReserve);
      const indexNeed = indexLines.join("\n").length;
      const mcpNeed = mcpLines.join("\n").length;
      if (indexNeed + mcpNeed <= bodyBudget) {
        indexBudget = indexNeed;
        mcpBudget = mcpNeed;
      } else {
        // Keep MCP discoverable but let a short MCP list spill its unused share
        // back to the path index.
        mcpBudget = Math.min(mcpNeed, Math.floor(bodyBudget * 0.35));
        indexBudget = Math.max(0, bodyBudget - mcpBudget);
        if (indexNeed < indexBudget) {
          indexBudget = indexNeed;
          mcpBudget = Math.max(0, bodyBudget - indexBudget);
        }
      }
    } else if (hasIndex) {
      indexBudget = Math.max(0, available - (INDEX_SECTION_HEAD.length + 1) - noteReserve);
    } else {
      mcpBudget = Math.max(0, available - (MCP_SECTION_HEAD.length + 1) - noteReserve);
    }
  }

  const indexFit = hasIndex ? fitLinesWithin(indexLines, indexBudget) : { body: "", omitted: 0 };
  const mcpFit = hasMcp ? fitLinesWithin(mcpLines, mcpBudget) : { body: "", omitted: 0 };
  const omittedTotal = indexFit.omitted + mcpFit.omitted;
  let indexBody = indexFit.body;
  let mcpBody = mcpFit.body;
  if (omittedTotal > 0) {
    const note = omittedLine(omittedTotal);
    if (indexFit.omitted > 0 && mcpFit.omitted === 0) indexBody = `${indexBody}\n${note}`;
    else if (mcpFit.omitted > 0 && indexFit.omitted === 0) mcpBody = `${mcpBody}\n${note}`;
    else if (mcpBody) mcpBody = `${mcpBody}\n${note}`;
    else if (indexBody) indexBody = `${indexBody}\n${note}`;
  }

  const sections = [];
  if (injectedSection) sections.push(injectedSection);
  if (indexBody) sections.push(`${INDEX_SECTION_HEAD}\n${indexBody}`);
  if (mcpBody) sections.push(`${MCP_SECTION_HEAD}\n${mcpBody}`);
  // Defensive fallback for the degenerate case where neither group could keep
  // even one row: still expose the omission summary without a header.
  if (omittedTotal > 0 && !indexBody && !mcpBody) sections.push(omittedLine(omittedTotal));

  return {
    injectedText,
    indexLines,
    activeCount: mounted.length,
    mcpNames,
    injectedChars,
    promptText: sections.join(SECTION_SEP),
  };
}
