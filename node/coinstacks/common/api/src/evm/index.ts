import { normalizeEvmAddress } from '@shapeshiftoss/address-validation'

export * from './abi'
export * from './l1GasPrice'
export * from './models'
export * from './moralisService'
export * from './rfox'

export const formatAddress = (address: string | undefined): string => (address ? normalizeEvmAddress(address) : '')
