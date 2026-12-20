import { overview } from '../dashboard/readmodel.js';
import { ctx, handle, networkOf, send } from './_shared.js';

export default handle(async (req, res) => send(res, 200, await overview(ctx(networkOf(req)), { readOnly: true })));
