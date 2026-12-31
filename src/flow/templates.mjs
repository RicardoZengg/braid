import fs from 'node:fs';
import path from 'node:path';
import { die } from '../cli-args.mjs';
import { braidHomeDir } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { nativeFlow } from './native.mjs';

const PR_REVIEW_SOURCE = `import { agent, synthesize } from '@ricardozengg/braid/flow';

// 可替换 target/model；所有评审与汇总保持只读。
const reviewInstructions =
  'Gate order: (1) verification evidence is mandatory — when a verify command or ' +
  'recorded result exists, check it first and report a failure as blocking; ' +
  '(2) the correctness review is required; (3) simplification advice is optional and ' +
  'never blocks. Inspect the requested diff and connected code. Return JSON with findings: ' +
  '[{ severity, citation: "file:line", evidence, impact, suggestion }]. ' +
  'Only report verified issues; return an empty findings array when none are found. ' +
  'Never invent file locations, test results, or claims.';
const codexReviewer = agent('codex/sol', {
  readonly: true,
  instructions: reviewInstructions,
});
const agyReviewer = agent('agy/neon', {
  readonly: true,
  instructions: reviewInstructions,
});
const reviewSynthesizer = agent('codex/sol', {
  readonly: true,
  instructions:
    'Merge duplicate findings, rank by severity, and retain file:line citations. ' +
    'Verify disputed claims against the code. Report uncertainty explicitly. ' +
    'Never fabricate evidence or claim tests ran without recorded results.',
});

export default async ({ prompt }) =>
  synthesize(prompt, {
    agents: [codexReviewer, agyReviewer],
    synthesizer: reviewSynthesizer,
    stage: 'pr-review',
  });
`;

const BUGFIX_TDD_SOURCE = `// 可替换 target/model，并按项目调整并发上限。
export const workflow = {
  pools: { codex: 1, agy: 1 },
  stages: [
    {
      key: 'reproduce',
      title: 'Diagnose and plan reproduction',
      tasks: [
        {
          key: 'diagnose',
          target: 'codex',
          model: 'sol',
          readonly: true,
          prompt:
            'Diagnose {{prompt}} without editing files. Cite file:line evidence, ' +
            'propose a failing regression test and exact reproduction command, ' +
            'and distinguish observed results from hypotheses.',
        },
      ],
    },
    {
      key: 'fix',
      title: 'Reproduce, fix, and verify',
      requiresApproval: true,
      tasks: [
        {
          key: 'implement',
          target: 'codex',
          model: 'sol',
          readonly: false,
          // 按项目替换测试命令；运行器会记录独立的验证结果。
          verify: 'npm test',
          inputs: [{ stageKey: 'reproduce', taskKey: 'diagnose' }],
          prompt:
            'Fix {{prompt}} using this diagnosis: {{stages.reproduce.diagnose}}. ' +
            'First add and run a regression test that fails for the reported bug; ' +
            'then make the smallest fix and rerun npm test. Mandatory verify: the ' +
            'recorded verification must pass before review — report a failure instead of ' +
            'claiming success. Report commands, exit codes, changed files, and remaining ' +
            'uncertainty. Do not commit or publish.',
        },
      ],
    },
    {
      key: 'review',
      title: 'Cross-model verification',
      // 硬门：前序 fix 任务的强制 verify 未通过时，本阶段不得启动。
      verifyGate: 'required',
      tasks: [
        {
          key: 'audit',
          target: 'agy',
          model: 'neon',
          readonly: true,
          inputs: [{ stageKey: 'fix', taskKey: 'implement' }],
          prompt:
            'Read-only review of the diff for {{prompt}}. Fix report and recorded ' +
            'verification evidence: {{stages.fix.implement}}. Gates: (1) mandatory verify ' +
            '— the recorded npm test verification must have passed; it is a hard gate, ' +
            'so if it failed, report the failure and stop; (2) required correctness review ' +
            '— inspect the regression test and code, then cite file:line findings; ' +
            '(3) optional simplify — suggest simplifications but never block on them. ' +
            'Never invent passing test results.',
        },
      ],
    },
  ],
};
`;

const TEMPLATES = [
  {
    id: 'pr-review',
    kind: 'functional',
    description: 'Parallel read-only cross-model review with ranked, cited findings.',
    source: PR_REVIEW_SOURCE,
  },
  {
    id: 'bugfix-tdd',
    kind: 'staged',
    description: 'Diagnosis, approved fix with npm test, and read-only cross-model review.',
    source: BUGFIX_TDD_SOURCE,
  },
];

export const FLOW_TEMPLATE_IDS = TEMPLATES.map(({ id }) => id);

export function listFlowTemplates() {
  return TEMPLATES.map(({ id, kind, description }) => ({ id, kind, description }));
}

export function initFlowTemplate(
  templateId,
  { workspaceRoot, global = false, name = null, force = false }
) {
  const template = TEMPLATES.find(({ id }) => id === templateId);
  if (!template) {
    throw new Error(
      `Unknown flow template "${templateId}". Available: ${FLOW_TEMPLATE_IDS.join(', ')}.`
    );
  }
  const flowName = name ?? templateId;
  if (typeof flowName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u.test(flowName)) {
    throw new Error(
      'Invalid flow name: use 1-48 letters, digits, _ or -, starting with a letter/digit.'
    );
  }
  const home = braidHomeDir();
  const plan = nativeFlow('init_plan', () => ({
    root: global ? process.cwd() : path.resolve(workspaceRoot),
    home: path.resolve(home),
    template: templateId,
    name: flowName,
    global,
    force,
  }));
  const filePath =
    plan?.filePath ??
    path.resolve(global ? home : path.join(workspaceRoot, '.braid'), 'flows', flowName, 'flow.mjs');
  const overwritten = fs.existsSync(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    fs.writeFileSync(filePath, template.source, { encoding: 'utf8', flag: force ? 'w' : 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new Error(`Flow already exists: ${filePath}. Use --force to overwrite.`, {
        cause: err,
      });
    }
    throw err;
  }
  return {
    ok: true,
    template: templateId,
    name: flowName,
    scope: plan?.scope ?? (global ? 'global' : 'workspace'),
    filePath,
    overwritten,
  };
}

export function runFlowInitCommand(opts) {
  if (!opts._[1]) {
    const templates = listFlowTemplates();
    process.stdout.write(
      (opts.json
        ? JSON.stringify(templates, null, 2)
        : templates.map((t) => `${t.id} (${t.kind}): ${t.description}`).join('\n')) + '\n'
    );
    return;
  }
  let result;
  try {
    result = initFlowTemplate(opts._[1], {
      workspaceRoot: repoRoot(process.cwd()),
      global: Boolean(opts.global),
      name: opts._[2] ?? null,
      force: Boolean(opts.force),
    });
  } catch (err) {
    die(err.message);
  }
  process.stdout.write(
    opts.json
      ? JSON.stringify(result) + '\n'
      : `Created ${result.filePath}\nRun: braid flow ${result.name} --wait --prompt "..."\n`
  );
}
