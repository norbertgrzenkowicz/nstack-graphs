function workflow(name, rows) {
  const nodes = [],
    edges = []
  let parents = []
  rows.forEach((row, i) => {
    parents = row.map(([label, kind, model, prompt], j) => {
      const id = `n${nodes.length + 1}`
      nodes.push({ id, label, kind, model, prompt, x: (j - (row.length - 1) / 2) * 292, y: i * 150 })
      for (const source of parents) edges.push({ id: `${source}-${id}`, source, target: id, label: '' })
      return id
    })
  })
  return { name, nodes, edges }
}
const approval = [
  'Approve release',
  'approval',
  '',
  'Inspect all evidence. Record the owner’s decision before any deployment.',
]
const review = [
  'Adversarial review',
  'review',
  'Astra',
  'Challenge assumptions. Reproduce failures and reject unresolved blockers.',
]
const tests = [
  'End-to-end tests',
  'test',
  'Helium',
  'Exercise real user paths on desktop and mobile. Attach evidence. Reject scores below 9/10.',
]
export const seeds = [
  workflow('Engineering', [
    [['Plan the change', 'agent', 'Opus', 'Define the data model, scope and acceptance checks.']],
    [
      [
        'Implement',
        'agent',
        'DeepSeek',
        'Implement the smallest complete change in an isolated worktree.',
      ],
    ],
    [
      tests,
      ['Code review', 'review', 'Codex', 'Check correctness, regression risk and test coverage.'],
      review,
    ],
    [approval],
  ]),
  workflow('Design', [
    [
      [
        'Explore references',
        'agent',
        'Helium',
        'Inspect live examples and identify useful interaction patterns.',
      ],
    ],
    [
      ['Desktop prototype', 'agent', 'Astra', 'Prototype the full keyboard and pointer experience.'],
      ['Mobile prototype', 'agent', 'Luna', 'Prototype a touch-first layout with accessible controls.'],
    ],
    [
      [
        'Visual critique',
        'review',
        'Helium',
        'Inspect rendered screens and interactions. Require 9/10 on both layouts.',
      ],
    ],
    [review],
  ]),
  workflow('Bug fix', [
    [['Reproduce', 'agent', 'Astra', 'Find the first failing step and capture a regression case.']],
    [['Repair', 'agent', 'DeepSeek', 'Fix the underlying cause.']],
    [tests, review],
  ]),
  workflow('Activation map', [
    [['Activation window', 'note', '', 'First meal within 10 minutes of signup.']],
    [['Activation query', 'note', '', 'Join first meal and signup events.']],
    [
      ['Funnel chart', 'note', '', 'Track the conversion rate.'],
      ['Experiment verdict', 'note', '', 'Compare both cohorts using the same window.'],
    ],
  ]),
]
