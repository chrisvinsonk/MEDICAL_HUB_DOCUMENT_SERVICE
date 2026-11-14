const app = require('./app');
const { ensureDirs } = require('./services/storage');
const port = Number(process.env.PORT || 3334);
ensureDirs().then(() => {
  app.listen(port, () => console.log(`Medical Hub Document Service listening on port ${port}`));
}).catch((e) => { console.error(e); process.exit(1); });
