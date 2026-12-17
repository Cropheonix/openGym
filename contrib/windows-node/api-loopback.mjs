/* Keeps the API on the loopback interface (a Node --import preload; changes nothing in the repo).
 *
 * api/server.js listens with listen(PORT) and no host, which binds every interface, so on a
 * host machine every device on the network could reach the API directly. The compose stack never
 * publishes that port: the API is reached through the web container alone, which is also what
 * makes TRUST_PROXY safe there. serve.mjs starts the API as `node --import this-file server.js`,
 * and this fills in 127.0.0.1 wherever the call names no host.
 *
 * Only calls without a host are touched: listen(port), listen(port, cb), listen(port, backlog, cb)
 * and listen({ port }). A call that names a host, or a path (a Unix socket), goes through as is.
 */
import http from 'node:http';
import net from 'node:net';

const LOOPBACK = '127.0.0.1';
const listen = http.Server.prototype.listen;

http.Server.prototype.listen = function (...args) {
  const [first, second] = args;
  const pathGiven = typeof first === 'string';
  const hostGiven = typeof second === 'string' || net.isIP(second)
    || (!!first && typeof first === 'object' && 'host' in first);
  if (!pathGiven && !hostGiven) {
    if (first && typeof first === 'object') args[0] = { ...first, host: LOOPBACK };
    else args.splice(1, 0, LOOPBACK);   // listen(port, '127.0.0.1', ...) in every remaining form
  }
  return listen.apply(this, args);
};
