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

const nodeWatchPatterns = {
  evm: ['node/coinstacks/common/api/**', '!node/coinstacks/common/api/src/utxo/**', 'node/packages/**', 'yarn.lock'],
  utxo: ['node/coinstacks/common/api/**', '!node/coinstacks/common/api/src/evm/**', 'node/packages/**', 'yarn.lock'],
  standalone: [
    'node/coinstacks/common/api/**',
    '!node/coinstacks/common/api/src/evm/**',
    '!node/coinstacks/common/api/src/utxo/**',
    'node/packages/**',
    'yarn.lock',
  ],
}

export default defineRailway((ctx) => {
  const environment = ctx.environment ?? ''

  const branch = deployBranches[environment]
  if (!branch) throw new Error(`No unchained deploy target for Railway environment "${environment}"`)

  const source = github('shapeshift/unchained', { branch, checkSuites: true })

  const nodeService = (name: string, appDir: string, sharedWatchPatterns: string[]) =>
    service(name, {
      source,
      build: {
        builder: 'DOCKERFILE',
        dockerfilePath: 'node/Dockerfile',
        watchPatterns: [`node/${appDir}/api/**`, ...sharedWatchPatterns],
      },
      deploy: { ...deploy, startCommand: `node dist/${name}/api/src/app.js` },
      replicas,
    })

  const nodeCoinstack = (name: string, sharedWatchPatterns: string[]) =>
    nodeService(name, `coinstacks/${name}`, sharedWatchPatterns)

  const goCoinstack = (name: string, sharedWatchPatterns: string[]) =>
    service(name, {
      source,
      build: {
        builder: 'DOCKERFILE',
        dockerfilePath: `go/coinstacks/${name}/build/Dockerfile`,
        watchPatterns: ['go/shared/**', ...sharedWatchPatterns, `go/coinstacks/${name}/**`],
      },
      deploy: { ...deploy, startCommand: '/go/bin/app -swagger swagger.json -swaggerui static/swaggerui' },
      replicas,
    })

  const evmCoinstacks = ['arbitrum', 'avalanche', 'base', 'bnbsmartchain', 'ethereum', 'gnosis', 'optimism', 'polygon']
  const utxoCoinstacks = ['bitcoin', 'bitcoincash', 'dogecoin', 'litecoin', 'zcash']

  return project('unchained', {
    variables: { managed: false },
    resources: [
      nodeService('proxy', 'proxy', nodeWatchPatterns.standalone),
      nodeCoinstack('solana', nodeWatchPatterns.standalone),
      group(
        'EVM Chains',
        evmCoinstacks.map((name) => nodeCoinstack(name, nodeWatchPatterns.evm))
      ),
      group(
        'UTXO Chains',
        utxoCoinstacks.map((name) => nodeCoinstack(name, nodeWatchPatterns.utxo))
      ),
      group('CosmosSDK Chains', [
        goCoinstack('cosmos', ['go/pkg/cosmos/**']),
        goCoinstack('mayachain', ['go/lib/**', 'go/radix/**', 'go/pkg/mayachain/**']),
        goCoinstack('thorchain', ['go/tsslib/**', 'go/pkg/thorchain/**']),
        goCoinstack('thorchain-v1', ['go/tsslib/**', 'go/pkg/thorchain/**']),
      ]),
    ],
  })
})
