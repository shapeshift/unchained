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

// root files need a leading slash: gitignore-style patterns without one match at any depth
const nodeBuildFiles = ['node/Dockerfile', '/package.json', '/yarn.lock', '/.yarnrc.yml', '/.yarn/**', '/tsconfig.json']

const nodeWatchPatterns = (...excludedCommonDirs: ('evm' | 'utxo')[]) => [
  'node/coinstacks/common/api/**',
  ...excludedCommonDirs.map((dir) => `!node/coinstacks/common/api/src/${dir}/**`),
  'node/packages/**',
  ...nodeBuildFiles,
]

const goLocalDevFiles = ['build/Dockerfile.local', 'docker-compose.yml', 'Makefile', 'sample.env']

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
      [`node/${appDir}/api/**`, `!node/${appDir}/api/nodemon.json`, ...sharedWatchPatterns],
      `node dist/${name}/api/src/app.js`
    )

  const goService = (name: string, sharedGoDirs: string[]) =>
    dockerService(
      name,
      `go/coinstacks/${name}/build/Dockerfile`,
      [
        `go/coinstacks/${name}/**`,
        ...goLocalDevFiles.map((file) => `!go/coinstacks/${name}/${file}`),
        ...['static', 'shared', ...sharedGoDirs].map((dir) => `go/${dir}/**`),
      ],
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
        goService('cosmos', ['pkg/cosmos']),
        goService('mayachain', ['lib', 'radix', 'pkg/mayachain']),
        goService('thorchain', ['tsslib', 'pkg/thorchain']),
        goService('thorchain-v1', ['tsslib', 'pkg/thorchain']),
      ]),
    ],
  })
})
