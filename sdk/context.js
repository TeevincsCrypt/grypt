// Loads the working context shared by the CLI, agent and dashboard:
// network, deployment record, keystore and a ready GryptClient.

import { Chain, GryptClient } from './client.js';
import { Keystore, defaultKeystorePath } from './keys.js';
import { loadDeployment } from './deployment.js';

export function loadContext({ network = process.env.GRYPT_NETWORK || 'testnet', contractId, requireAccount = true } = {}) {
  const chain = new Chain(network);
  const keystore = new Keystore(defaultKeystorePath(network));
  const deployment = loadDeployment(network);
  const id = contractId || process.env.GRYPT_ACCOUNT || deployment?.contractId;
  if (requireAccount && !id) {
    throw new Error(`no Grypt account on ${network}: run \`grypt${network === 'testnet' ? '' : ` -n ${network}`} init\` or set GRYPT_ACCOUNT`);
  }
  const client = id ? new GryptClient({ contractId: id, chain }) : null;
  const token = process.env.GRYPT_TOKEN || deployment?.token || chain.nativeToken;
  return { network, chain, keystore, deployment, client, token };
}
