// Networks the public dashboard can switch between, with deployment status
// and whether each network's protocol supports Grypt (ML-DSA host functions).
import { networks } from '../dashboard/readmodel.js';
import { defaultNetwork, handle, send } from './_shared.js';

export default handle(async (_req, res) => send(res, 200, await networks({ readOnly: true, defaultNetwork }), { cache: 60 }));
