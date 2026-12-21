export const grokBot = { harness: 'grokbot', model: 'Grok Bot' }

export function attemptRoute(node, step) {
  return step.backup ? node.backups[step.backup - 1] : node
}

export function external(route) {
  return route.harness === grokBot.harness
}
