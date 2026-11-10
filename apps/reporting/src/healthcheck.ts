import { checkHeartbeat, heartbeatPath } from './heartbeat';

// Point d'entrée du HEALTHCHECK de l'image (`node dist/healthcheck.js`). La
// logique est dans `heartbeat.ts`, testée ; ce fichier ne fait que l'appeler.
void checkHeartbeat(heartbeatPath(process.env)).then((code) => process.exit(code));
