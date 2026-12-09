import { defineRailway, github, group, project, service } from 'railway/iac'

const deployBranches: Record<string, string> = {
  production: 'main',
  develop: 'develop',
}

const deploy = {
  healthcheckPath: '/health',
  restartPolicyType: 'ALWAYS',
} as const

const replicas = { 'us-west2': 1 }

const nodeWatchPatterns = (...excludedCommonDirs: ('evm' | 'utxo')[]) => [
  'node/coinstacks/common/api/**',
  ...excludedCommonDirs.map((dir) => `!node/coinstacks/common/api/src/${dir}/**`),
  'node/packages/**',
  'yarn.lock',
]

export default defineRailway((ctx) => {
  const environment = ctx.environment ?? ''

  const branch = deployBranches[environment]
  if (!branch) throw new Error(`No unchained deploy target for Railway environment "${environment}"`)

  const source = github('shapeshift/unchained', { branch, checkSuites: true })

  const dockerService = (name: string, dockerfilePath: string, watchPatterns: string[], startCommand: string) =>
    service(name, {
      source,
      build: { builder: 'DOCKERFILE', dockerfilePath, watchPatterns },
      deploy: { ...deploy, startCommand },
      replicas,
    })

  const nodeService = (name: string, sharedWatchPatterns: string[], appDir = `coinstacks/${name}`) =>
    dockerService(
      name,
      'node/Dockerfile',
      [`node/${appDir}/api/**`, ...sharedWatchPatterns],
      `node dist/${name}/api/src/app.js`
    )

  const goService = (name: string, sharedWatchPatterns: string[]) =>
    dockerService(
      name,
      `go/coinstacks/${name}/build/Dockerfile`,
      ['go/shared/**', ...sharedWatchPatterns, `go/coinstacks/${name}/**`],
      '/go/bin/app -swagger swagger.json -swaggerui static/swaggerui'
    )

  const evmCoinstacks = ['arbitrum', 'avalanche', 'base', 'bnbsmartchain', 'ethereum', 'gnosis', 'optimism', 'polygon']
  const utxoCoinstacks = ['bitcoin', 'bitcoincash', 'dogecoin', 'litecoin', 'zcash']

  return project('unchained', {
    variables: { managed: false },
    resources: [
      nodeService('proxy', nodeWatchPatterns('evm', 'utxo'), 'proxy'),
      nodeService('solana', nodeWatchPatterns('evm', 'utxo')),
      group(
        'EVM Chains',
        evmCoinstacks.map((name) => nodeService(name, nodeWatchPatterns('utxo')))
      ),
      group(
        'UTXO Chains',
        utxoCoinstacks.map((name) => nodeService(name, nodeWatchPatterns('evm')))
      ),
      group('CosmosSDK Chains', [
        goService('cosmos', ['go/pkg/cosmos/**']),
        goService('mayachain', ['go/lib/**', 'go/radix/**', 'go/pkg/mayachain/**']),
        goService('thorchain', ['go/tsslib/**', 'go/pkg/thorchain/**']),
        goService('thorchain-v1', ['go/tsslib/**', 'go/pkg/thorchain/**']),
      ]),
    ],
  })
})
