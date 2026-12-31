const routes = {
  luna: {
    harness: 'opencode',
    model: 'openai/gpt-6-luna',
    effort: 'medium',
    backups: [{ harness: 'codex', model: 'gpt-6-luna', effort: 'medium' }],
  },
  astra: {
    harness: 'opencode',
    model: 'openai/gpt-6.3-astra',
    effort: 'high',
    backups: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' }],
  },
  deepseek: {
    harness: 'opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    effort: 'high',
    backups: [{ harness: 'codex', model: 'gpt-6-luna', effort: 'high' }],
  },
  helium: {
    harness: 'agy',
    model: 'gemini-helium',
    effort: 'high',
    backups: [{ harness: 'opencode', model: 'openai/gpt-6.3-astra', effort: 'high' }],
  },
  opus: {
    harness: 'agy',
    model: 'claude-opus-5-5',
    effort: 'high',
    backups: [{ harness: 'opencode', model: 'openai/gpt-6.3-astra', effort: 'high' }],
  },
  codex: {
    harness: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'high',
    backups: [{ harness: 'opencode', model: 'openai/gpt-6.3-astra', effort: 'high' }],
  },
  xcode: { model: 'Xcode' },
  grok: { harness: 'grokbot', model: 'Grok Bot' },
  manual: {},
}
const skills = (...pins) => ({ mode: 'auto', pins })
const off = { mode: 'off' }

function workflow(name, columns, links) {
  const nodes = []
  columns.forEach((row, rowIndex) => {
    row.forEach((entry, columnIndex) => {
      const { id, label, kind, prompt, route = routes.manual, skills: selection } = entry
      const { harness, model = '', effort, backups } = route
      nodes.push({
        id,
        label,
        kind,
        ...(harness ? { harness } : {}),
        model,
        ...(effort ? { effort } : {}),
        ...(backups ? { backups } : {}),
        ...(selection ? { skills: selection } : {}),
        prompt,
        x: (columnIndex - (row.length - 1) / 2) * 330,
        y: rowIndex * 170,
      })
    })
  })
  return {
    name,
    norbMode: true,
    nodes,
    edges: links.map(([source, target, loop]) => ({
      id: `e-${source}-${target}`,
      source,
      target,
      label: '',
      ...(loop ? { loop } : {}),
    })),
  }
}

export const seeds = [
  workflow(
    'Ship a change',
    [
      [
        {
          id: 'scope',
          label: 'Scope or reproduce',
          kind: 'agent',
          route: routes.luna,
          skills: skills('tdd', 'codebase-design'),
          prompt:
            'Infer one target project from the task, manifests and nearby examples. For a bug, reproduce the first failing step and add the smallest failing regression test or repro script; record the base commit and exact command. For a feature or performance change, write a plan of at most 12 lines naming files, data model, smallest complete behavior and 3-5 observable acceptance checks. Freeze the base SHA, target behavior and verification command. Do not implement the production change. State assumptions; if blocked, return the exact blocker. Work only in this workspace; no push, merge, upload, publish, spend or live installation. Return a compact handoff with base SHA, target, acceptance checks, command and evidence or blocker.',
        },
      ],
      [
        {
          id: 'implement',
          label: 'Implement',
          kind: 'agent',
          route: routes.deepseek,
          skills: skills('tdd', 'principle-prove-it-works'),
          prompt:
            'Follow the Scope output and task. Make the smallest complete change in this worktree. Add or update regression and feature tests, run the relevant suite and targeted checks, and fix until green. Touch no unrelated files. Do not push, merge, upload, publish, spend or live-install. Report changed files, commands, exact results and any open question.',
        },
      ],
      [
        {
          id: 'verify',
          label: 'Verify',
          kind: 'test',
          route: routes.luna,
          skills: skills('principle-prove-it-works'),
          prompt:
            'Independently verify the dependency evidence against the original task and Scope criteria. Re-run the reproduction or acceptance command and relevant test suite. For CLI, MCP or harness changes, exercise a real request and check the response. Do not edit files. Fail when evidence is missing or uncertain. Return only JSON {"passed":boolean,"output":"commands, exit codes and observed output"} and no other text.',
        },
        {
          id: 'review',
          label: 'Diff review',
          kind: 'review',
          route: routes.astra,
          skills: skills('blast-radius', 'principle-prove-it-works'),
          prompt:
            'Independently review the diff against the frozen base SHA and Scope criteria. Check correctness, regressions, scope creep, missing tests and whether the change matches the acceptance checks. Do not edit files. Do not nitpick style. Return only JSON {"passed":boolean,"output":"verdict with specific file references and defects"} and no other text. Fail on unresolved defects or missing evidence.',
        },
      ],
    ],
    [
      ['scope', 'implement'],
      ['scope', 'verify'],
      ['scope', 'review'],
      ['implement', 'verify'],
      ['implement', 'review'],
      ['verify', 'implement', 3],
      ['review', 'implement', 3],
    ],
  ),
  workflow(
    'UI craft pass',
    [
      [
        {
          id: 'capture',
          label: 'Capture baseline',
          kind: 'agent',
          route: routes.luna,
          skills: skills('ui-references', 'extract-taste'),
          prompt:
            'Before editing, run the current app or site and capture baseline screenshots at mobile 390x844 and desktop 1440x900 (use the simulator or omarchy agent look when relevant). Read project design tokens and up to three supplied or local reference targets; do not invent assets. Record the preview or run command, routes or fixtures, viewport sizes, screenshot paths, current defects and concrete tokens. If no headless renderer or display is available, return the exact blocker instead of claiming success. Do not live-install or publish. Return a compact handoff with screenshot paths and replay commands.',
        },
      ],
      [
        {
          id: 'build',
          label: 'Build UI',
          kind: 'agent',
          route: routes.astra,
          skills: skills('emil-design-eng', 'apple-design'),
          prompt:
            'Implement the UI change against the Capture handoff and task. Work in one pass for desktop and mobile using only tokens and patterns present in the project. Cover keyboard, pointer, touch, focus, hover, press, loading, empty and error states; respect reduced motion. Re-run the preview and capture after-screenshots with the same paths and viewports as before. Use real data or fixtures; no lorem ipsum or placeholder behavior. Do not push, merge, upload, publish, spend or live-install. Return changed files, screenshot paths, replay command and caveats.',
        },
      ],
      [
        {
          id: 'qa',
          label: 'Visual QA',
          kind: 'test',
          route: routes.helium,
          skills: skills('better-interface', 'better-accessibility'),
          prompt:
            'Open the actual rendered before and after screenshots at desktop 1440x900 and mobile 390x844, or the relevant simulator and desktop captures. Independently verify the change against the task and Capture criteria. Inspect typography, spacing, contrast, focus, hover and press states, keyboard reachability, overflow at 320px, empty and error states, motion and reduced motion. Cite exact files and coordinates and list blocking defects. Do not edit files. Return only JSON {"passed":boolean,"output":"verdict, concrete observations with screenshot paths and coordinates, and any blocker"} and no other text. Fail when captures are missing, a required state was not rendered or a blocking defect remains.',
        },
      ],
    ],
    [
      ['capture', 'build'],
      ['capture', 'qa'],
      ['build', 'qa'],
      ['qa', 'build', 3],
    ],
  ),
  workflow(
    'App release',
    [
      [
        {
          id: 'prepare',
          label: 'Prepare candidate',
          kind: 'agent',
          route: routes.codex,
          skills: skills('playbook:release-cut', 'show-me-your-work'),
          prompt:
            'Use the selected project and task. Resolve the release candidate: current SHA, last release tag, version policy, build number, changelog, platform and target. Bump version and build, update the changelog, run unit tests and write a concise release manifest when the task requests a new candidate. Record the candidate SHA, version, build, platform, required signed-archive command and blockers. If version, release ref, signing or platform is ambiguous, stop with the exact blocker. Never claim a signed archive was produced in this sandbox. Do not push, merge, upload, publish, spend or live-install. Return commands and observed outputs.',
        },
      ],
      [
        {
          id: 'suite',
          label: 'Configured suite',
          kind: 'test',
          route: routes.xcode,
          skills: off,
          prompt:
            'Run the configured Xcode scheme, destination and action for this project on the Mac build host. Return the real suite output and exit status. If the Xcode worker or project profile is not configured, report the exact missing prerequisite instead of claiming success.',
        },
        {
          id: 'audit',
          label: 'Release audit',
          kind: 'review',
          route: routes.astra,
          skills: skills('blast-radius', 'playbook:release-cut'),
          prompt:
            'Independently audit the release candidate evidence against the task and Prepare manifest. Check candidate SHA, diff since the last tag, version and build consistency, changelog, privacy strings, entitlements, signing status, IAP and paywall paths, crash risks and store metadata limits. The Xcode worker is unsigned, so flag missing single-build and signing proof. Do not edit files. Return only JSON {"passed":boolean,"output":"cited candidate ID, checks, blockers and evidence gaps"} and no other text. Fail on missing or ambiguous build identity.',
        },
      ],
      [
        {
          id: 'approve',
          label: 'Approve external release',
          kind: 'approval',
          prompt:
            'Inspect the prepared candidate, configured suite result and release audit. Approve only a specific candidate ID, version, build and exact App Store Connect action (for example TestFlight group assignment, metadata change or submit for review). Record the owner decision, candidate and scope. This approval does not grant push, merge, spend or payment changes; stop if the candidate is ambiguous.',
        },
      ],
      [
        {
          id: 'web',
          label: 'Drive App Store Connect',
          kind: 'agent',
          route: routes.grok,
          skills: skills('principle-prove-it-works', 'principle-separate-create-and-publish'),
          prompt:
            'Use your own browser session on App Store Connect. Work only for the approved candidate, app, version, build and action recorded in the approval and task. Verify the app, version, build and current state before acting. Capture before and after screenshots or URLs as evidence. Stop and report on 2FA, captcha, missing or mismatched build, pricing or payment changes, unclear scope or any unexpected irreversible prompt. Do not upload an IPA through a web form or claim a signed binary was uploaded; build, sign and upload stay on the Mac or CI path. Do not edit unrelated apps, agreements, pricing or credentials. Report evidence and blockers through the run actions for this attempt.',
        },
      ],
      [
        {
          id: 'verify',
          label: 'Verify store state',
          kind: 'review',
          route: routes.astra,
          skills: skills('principle-prove-it-works', 'principle-truth-bank-only'),
          prompt:
            'Independently verify the App Store Connect evidence against the approved scope and candidate. Check that the app, version, build, action and resulting state match; confirm before and after evidence exists and no unapproved change occurred. Do not edit files. Return only JSON {"passed":boolean,"output":"verified IDs, state, evidence paths and any blocker"} and no other text. Fail if evidence is missing, mismatched or scope was exceeded.',
        },
      ],
    ],
    [
      ['prepare', 'suite'],
      ['prepare', 'audit'],
      ['suite', 'approve'],
      ['audit', 'approve'],
      ['approve', 'web'],
      ['approve', 'verify'],
      ['web', 'verify'],
    ],
  ),
  workflow(
    'Growth creative',
    [
      [
        {
          id: 'brief',
          label: 'Brief and source',
          kind: 'agent',
          route: routes.luna,
          skills: skills('principle-truth-bank-only', 'playbook:marketing-campaign'),
          prompt:
            'Turn the task into a tight creative brief using only project-local past results, product facts and supplied sources. Name channel, audience, locale, format and limits. Cite source files or URLs for every product claim and list three distinct angles or hooks with what would falsify each. Never invent metrics, reviews or endorsements. If local sources are missing, state the gap instead of filling it. No paid API calls, panel runs, posting or external messages. Return source IDs, the brief and a facts manifest.',
        },
      ],
      [
        {
          id: 'variants',
          label: 'Draft variants',
          kind: 'agent',
          route: routes.deepseek,
          skills: skills('unslop', 'better-writing'),
          prompt:
            'Write the requested variants as separate files in the workspace. Default to three hooks with one distinct angle each; write more only if the task asks. Use Brief facts only; label each variant with its angle and claim source IDs. Keep each variant publish-ready for the named channel and within its limits. Apply unslop. When the task is in Polish, apply naturalna-polszczyzna. Avoid unsupported numbers, guarantees and fake testimonials. Do not render, call paid services or post. Return the file list and notes.',
        },
      ],
      [
        {
          id: 'package',
          label: 'Package assets',
          kind: 'agent',
          route: routes.luna,
          skills: skills('show-me-your-work', 'principle-prove-it-works'),
          prompt:
            'Package every variant into deliverables the operator can review or post: copy files with character and limit counts, and rendered visuals at required dimensions using existing deterministic project renderers, scripts and real product screenshots. Do not invent footage or assets. Write a manifest with variant IDs, paths, dimensions, counts and the exact panel command if a panel test is wanted. Accept existing matching panel results when supplied; never fabricate scores. No paid API calls, posting or external messages. If a renderer is unavailable, return the exact blocker.',
        },
      ],
      [
        {
          id: 'rank',
          label: 'Inspect and rank',
          kind: 'review',
          route: routes.astra,
          skills: skills('synthetic-panel', 'principle-truth-bank-only'),
          prompt:
            'Independently inspect every packaged variant against the Brief, channel limits and source facts. Reject unsupported claims, unsafe text placement or missing deliverables. Use supplied or existing panel results only when they match audience, sample and scoring; otherwise rank editorially and say so. Do not edit files, call paid services or post. Return only JSON {"passed":boolean,"output":"winner ID, ranked evidence, rejected variants with reasons and the next posting step"} and no other text. Fail when a deliverable is missing, a claim is unsourced or limits are violated.',
        },
      ],
      [
        {
          id: 'approve',
          label: 'Approve post',
          kind: 'approval',
          prompt:
            'Owner reviews the ranked variant, sources and packaged assets. Approve only a specific variant and channel for public posting. This workflow does not post, spend or send messages; record the decision and reason.',
        },
      ],
    ],
    [
      ['brief', 'variants'],
      ['brief', 'rank'],
      ['variants', 'package'],
      ['package', 'rank'],
      ['rank', 'approve'],
    ],
  ),
  workflow(
    'One experiment',
    [
      [
        {
          id: 'freeze',
          label: 'Freeze experiment',
          kind: 'review',
          route: routes.opus,
          skills: skills('playbook:hillclimb', 'benchmark-checklist'),
          prompt:
            'Read the current experiment state, logs and task. Validate an existing baseline and freeze exactly one testable hypothesis: metric and direction, baseline value and command, fixed data split and seeds, budget or time cap and keep or discard rule. Do not edit files or launch runs. Return only JSON {"passed":boolean,"output":"hypothesis, baseline command, metrics, seed and split, budget, stop rule and any blocker"} and no other text. Fail when the baseline or measurement is missing or ambiguous.',
        },
      ],
      [
        {
          id: 'trial',
          label: 'Run bounded trial',
          kind: 'agent',
          route: routes.deepseek,
          skills: skills('playbook:autonomous-run', 'playbook:pause-safely'),
          prompt:
            'Implement and run exactly one bounded trial from the frozen experiment inside this workspace, or ingest an already completed external run logs and config without launching paid compute. Log revision, seed, config, elapsed time, cost, raw metrics, output paths and resume command. Stop at the frozen budget or stop rule. Never spend money, launch Colab or paid compute, delete data or push. Return a compact evidence handoff with exact commands and paths.',
        },
      ],
      [
        {
          id: 'evaluate',
          label: 'Evaluate evidence',
          kind: 'review',
          route: routes.astra,
          skills: skills('benchmark-checklist', 'principle-prove-it-works'),
          prompt:
            'Independently evaluate the trial against the frozen experiment provided directly by Freeze and the task. Check code and config, recompute metric deltas from raw artifacts, check leakage, parity, cap, time and reproducibility. Do not edit files. Return only JSON {"passed":boolean,"output":"verdict KEEP, DISCARD or NEXT with recomputed metrics, evidence paths, budget check and blockers"} and no other text. A valid negative result passes with DISCARD; invalid or missing evidence fails.',
        },
      ],
    ],
    [
      ['freeze', 'trial'],
      ['freeze', 'evaluate'],
      ['trial', 'evaluate'],
    ],
  ),
  workflow(
    'Adversarial loop',
    [
      [
        {
          id: 'doer',
          label: 'Doer',
          kind: 'agent',
          route: routes.deepseek,
          skills: skills('tdd', 'principle-prove-it-works'),
          prompt:
            'Do the task in this workspace. Inspect the task and project first and state assumptions instead of asking questions. When the request includes a correction from the adversarial reviewer, address every blocking finding while preserving prior correct work in the workspace. Make the smallest complete change, add or update tests or verification artifacts and run real checks. Do not push, merge, upload, publish, spend or live-install. Return a compact handoff with changed files, commands, exact results and any blocker.',
        },
      ],
      [
        {
          id: 'reviewer',
          label: 'Adversarial reviewer',
          kind: 'review',
          route: routes.astra,
          skills: skills('blast-radius', 'principle-truth-bank-only', 'principle-prove-it-works'),
          prompt:
            'Act as one adversarial reviewer. Review the current workspace and doer output cold against the task and intent. Try to break the work: reproduce every code failure with a real command or test, check artifacts against the brief and source facts, and reject unsupported claims, regressions, missing edge cases and unverifiable evidence. Do not edit files. Ignore cosmetic nitpicks. Return only JSON {"passed":boolean,"output":"blocking findings with exact paths or commands and what fixes each; if approved, approval evidence and residual risk"} and no other text. Set passed false with concrete findings while any blocking finding remains; set passed true only when the work is ready to submit.',
        },
      ],
      [
        {
          id: 'submit',
          label: 'Submit approved work',
          kind: 'agent',
          route: routes.deepseek,
          skills: skills('show-me-your-work', 'principle-prove-it-works'),
          prompt:
            'The adversarial reviewer approved the work. Treat the reviewer verdict as the final gate and do not start new work. Inspect the workspace and approved diff or artifacts, verify the result is coherent and produce the final submission for the owner: concise outcome, changed files or artifacts, verification commands and results, reviewer evidence, residual risks and integration notes. Do not push, merge, upload, publish, spend or live-install; leave the approved changes in the workspace.',
        },
      ],
    ],
    [
      ['doer', 'reviewer'],
      ['reviewer', 'submit'],
      ['reviewer', 'doer', 10],
    ],
  ),
  workflow(
    'UI from inspiration',
    [
      [
        {
          id: 'doer',
          label: 'Build UI from inspiration',
          kind: 'agent',
          route: routes.astra,
          skills: skills('emil-design-eng', 'apple-design'),
          prompt:
            'Read the task and the inspiration photo it names by local path or URL. If the photo is missing or unreadable, stop with the exact blocker instead of guessing. Before editing, run the current app or site and capture baseline screenshots at mobile 390x844 and desktop 1440x900, or the relevant simulator or desktop captures. Implement the UI change for desktop and mobile using project tokens and patterns. Take layout, hierarchy, type, color, spacing, motion and interaction cues from the inspiration photo without copying unrelated content or branding. Cover keyboard, pointer, touch, focus, hover, press, loading, empty and error states and respect reduced motion; use real data or fixtures, no lorem ipsum. Re-run the preview and capture after screenshots at the same viewports. When the request includes a correction from the quality gate reviewer or E2E tester, fix every blocking defect while preserving prior correct work. Do not push, merge, upload, publish, spend or live-install. Return changed files, screenshot paths, replay command and caveats.',
        },
      ],
      [
        {
          id: 'reviewer',
          label: 'Quality gate',
          kind: 'review',
          route: routes.helium,
          skills: skills('better-interface', 'better-accessibility'),
          prompt:
            'Act as the visual quality gate. Open the inspiration photo and the actual before and after rendered screenshots at mobile 390x844 and desktop 1440x900, or the relevant simulator or desktop captures. Compare the implementation against the inspiration photo, task and project design tokens. Inspect hierarchy, typography, layout, spacing, contrast, color, states, accessibility, overflow and motion; run the app or preview when that evidence is needed. Do not edit files. Reject unsupported deviations, missing states, clipping and inaccessible controls; ignore cosmetic taste nitpicks. Return only JSON {"passed":boolean,"output":"blocking visual defects with exact screenshot paths and coordinates, or approval evidence and residual risk"} and no other text. Set passed false with concrete fixes while blocking issues remain; pass only when the UI is ready for E2E and manual testing.',
        },
      ],
      [
        {
          id: 'tester',
          label: 'E2E and manual testing',
          kind: 'test',
          route: routes.luna,
          skills: skills('show-me-your-work', 'principle-prove-it-works'),
          prompt:
            'Act as the end-to-end and manual-testing gate. Use the project E2E or test commands and a real browser or simulator to exercise the changed UI on desktop and mobile: load the app, follow the main user path, exercise keyboard, pointer and touch states, empty and error states and the changed flow. Capture screenshots, logs and exits as evidence. Do not fix production code. Return only JSON {"passed":boolean,"output":"commands, exit codes, steps exercised, observed output, failures and evidence paths"} and no other text. Fail on any reproducible failure, console error or missing evidence and report exact reproduction steps and blockers.',
        },
      ],
    ],
    [
      ['doer', 'reviewer'],
      ['doer', 'tester'],
      ['reviewer', 'tester'],
      ['reviewer', 'doer', 10],
      ['tester', 'doer', 10],
    ],
  ),
]
