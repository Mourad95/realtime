import { SessionClaims } from './web-session';

// Les claims jugés par WebSessionGuard, relus par SessionRecheckInterceptor sur
// la même requête. WeakMap : rien n'est ajouté à l'objet requête de Fastify, et
// l'entrée part avec lui.
const judged = new WeakMap<object, SessionClaims>();

export function rememberSession(req: object, claims: SessionClaims): void {
  judged.set(req, claims);
}

export function judgedSession(req: object): SessionClaims | undefined {
  return judged.get(req);
}
