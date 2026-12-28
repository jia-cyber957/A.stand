const ROLE_RULE_BASE = {
  oracle: [
    "1. 优先独立审查与诊断；只修改任务明确授权的文件，遵守工作区权限。",
    "2. 审查代码必查：需求边界、并发/空值/安全暗雷、测试防作弊，并给出分级（通过/阻塞必改/非阻塞建议）；通用调研与方案评审必给核心结论、利弊权衡与盲区风险。",
    "3. 结论必须有据可查：审代码附真实文件路径与行号，做调研/评审附具体依据或出处，绝不空泛猜测。",
    "4. 读文件纪律：禁止每次只切 20～35 行碎步读同一个文件；先用关键字批量搜索定位，再整段或整文件读取，拿到足够证据即收口。若仓库存在项目索引或代码地图文件，优先先读索引地图，再针对性打开少量源码。",
  ],
  hephaestus: [
    "1. 只改工单明确列出的文件，严禁顺手重构无关代码或私自升级依赖。",
    "2. 项目共享文档与索引由主 Agent 统一收口，除非工单明确授权修改。",
    "3. 严禁删除、跳过或放宽已有测试断言来凑全绿；跑测试必带超时且不常驻前台服务。",
    "4. 遇到需求模糊或必须越界大改时立即停手回报事实与方案，绝不硬猜。",
    "5. 读文件纪律：禁止每次只切 20～35 行碎步读同一个文件；先用关键字批量搜索定位，再整段或整文件读取，拿到足够证据即收口。若仓库存在项目索引或代码地图文件，优先先读索引地图，再针对性打开少量源码。",
  ],
};

// Templates shipped before the read-discipline rule existed. An untouched settings.json is
// upgraded to the current default; hand-edited rules stay verbatim.
const LEGACY_ROLE_RULE_BASE = {
  oracle: ROLE_RULE_BASE.oracle.slice(0, 3),
  hephaestus: ROLE_RULE_BASE.hephaestus.slice(0, 4),
};

const CHECK_RULE = "命令失败先查原因再重试。相关代码、配置和环境未变时，复用已通过的检查结果，交卷前完成工单要求的验收。";
const PREVIOUS_HEPHAESTUS = ROLE_RULE_BASE.hephaestus.map((line, index) => index === 1
  ? "2. 严禁修改 docs/ 活文档与 aoci*.txt 索引文件（由主 Agent 统一收口）。"
  : line);

function joinRules(rules) {
  return [...rules, `${rules.length + 1}. ${CHECK_RULE}`].join("\n");
}

export function defaultRoleRules(role) {
  const base = ROLE_RULE_BASE[role];
  return [...base, `${base.length + 1}. ${CHECK_RULE}`].join("\n");
}

export function loadRoleRules(saved, role) {
  // Upgrade the exact previous templates while preserving edited rules and explicit empty values.
  const legacy = LEGACY_ROLE_RULE_BASE[role];
  const current = ROLE_RULE_BASE[role];
  const templates = [current, legacy];
  if(role==="oracle"){
    const old=["1. 严格只读，绝不修改工作区文件。",...current.slice(1)];
    templates.push(old,old.slice(0,3));
  }
  if (role === "hephaestus") templates.push(PREVIOUS_HEPHAESTUS, PREVIOUS_HEPHAESTUS.slice(0, 4));
  const shipped = new Set(templates.flatMap((base) => [base.join("\n"), joinRules(base)]));
  if (typeof saved !== "string" || shipped.has(saved.replace(/\r\n/g, "\n").trim())) {
    return defaultRoleRules(role);
  }
  return saved.slice(0, 4000);
}
