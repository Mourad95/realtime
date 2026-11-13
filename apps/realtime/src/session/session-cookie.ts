import { UnauthorizedException } from '@nestjs/common';
import { verify as verifyJwt } from 'jsonwebtoken';
import { parseCookie } from 'cookie';
import { SessionClaims } from './web-session';

// Nom du cookie JWT — doit rester aligné avec hub/api, `config/env.js`
// § `config.cookie.name` (valeur actuelle "token").
//
// Cité par SYMBOLE et non par plage de lignes : une plage qui traverse une
// frontière de dépôt est invérifiable par construction — la CI de ce service
// n'a jamais `hub/api` sous la main, et le check `wiki-citations` ne scanne
// que `wiki/`. Celle qui figurait ici (`:181-183`) pointait de fait la
// validation des endpoints Modal, et nommait un symbole (`envConfig`) qui
// n'existe nulle part dans hub/api.
//
// Configurable par env pour ne pas nécessiter un redéploiement si hub/api
// changeait ce nom, mais le défaut reflète la valeur réelle actuellement
// déployée — jamais une chaîne vide qui condamnerait l'authentification à
// toujours échouer.
const COOKIE_NAME = process.env.COOKIE_NAME ?? 'token';

// Jeton d'api-legacy pour Unity et jeton d'accès de la session mobile du HUB :
// hub/api les refuse sur toute route de session web (`isMobileToken`,
// `services/identity/mobileToken.ts`, appelé par `UserAuthService.js`).
const MOBILE_TOKEN_AUDIENCE = 'pianogo-mobile';

/** Les claims du cookie de session, signature vérifiée ; sinon `UnauthorizedException`. */
export function verifySessionCookie(cookieHeader: string | undefined): SessionClaims {
  const token = parseCookie(cookieHeader ?? '')[COOKIE_NAME];
  if (!token) {
    throw new UnauthorizedException();
  }

  try {
    // hub/api signe avec jwt.sign(payload, JWT_SECRET) sans option
    // `algorithm` explicite (api/services/AuthService.js) → HS256 par
    // défaut. Restreindre `algorithms` ici à ['HS256'] à la vérification
    // ferme la porte à une attaque par confusion d'algorithme, sans rien
    // changer pour un token légitime émis par hub/api.
    //
    // ⚠️ Les trois backends Sails ont des JWT_SECRET différents : celui-ci
    // doit être la valeur de hub/api, jamais celle d'api-legacy ou de
    // webapp-v2.
    const decoded = verifyJwt(token, process.env.JWT_SECRET as string, { algorithms: ['HS256'] });
    if (typeof decoded !== 'object' || !decoded.userId || decoded.aud === MOBILE_TOKEN_AUDIENCE) {
      throw new UnauthorizedException();
    }
    return decoded as SessionClaims;
  } catch (err) {
    if (err instanceof UnauthorizedException) {
      throw err;
    }
    // Statut ≠ 200 ⇒ le navigateur ferme le flux (spec HTML) ; hub/front
    // sonde alors la session et ne reconnecte que si elle vit encore
    // (hub/front, `useRealtimeConnection.ts` § `source.onerror`).
    throw new UnauthorizedException();
  }
}
