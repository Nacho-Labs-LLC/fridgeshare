const { server, initializeServer } = require('../../apps/selfhost/server');
initializeServer().then(() => server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))).catch((error) => { console.error(error); process.exit(1); });
