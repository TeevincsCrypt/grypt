import { history } from '../dashboard/readmodel.js';
import { ctx, handle, send } from './_shared.js';

export default handle(async (_req, res) => send(res, 200, await history(ctx(), { readOnly: true }), { cache: 30 }));
