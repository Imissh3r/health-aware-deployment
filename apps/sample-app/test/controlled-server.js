import { registerHooks } from 'node:module';
import { Server } from 'node:net';

const poolSource = `
  import { EventEmitter } from 'node:events';
  export class Pool extends EventEmitter {
    async query(sql) {
      process.send({ event: 'query', sql });
      if (process.env.TEST_HOLD_QUERY === 'true') {
        await new Promise(resolve => process.once('message', resolve));
      }
      if (process.env.TEST_DATABASE_DOWN === 'true') throw new Error('database unavailable');
      return { rows: [{ '?column?': 1 }] };
    }
    async end() {
      process.send({ event: 'pool-end' });
    }
  }
  export default { Pool };
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@prometheus-io/client') process.send({ event: 'metrics-import' });
    if (specifier === 'pg') {
      return { url: 'data:text/javascript,' + encodeURIComponent(poolSource), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

const listen = Server.prototype.listen;
Server.prototype.listen = function (port, ...args) {
  this.once('listening', () => {
    process.send({ event: 'listening', requested: String(port), port: this.address().port });
  });
  // Exercise the default port selection while avoiding collisions on test hosts.
  return listen.call(this, port === 9464 ? 0 : port, ...args);
};

await import('../server.js');
