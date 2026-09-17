# nginx — prérequis du canal temps réel

Rien de ce qui suit n'est versionné côté hôte : la configuration nginx vit sur
les machines. Ce fichier est la référence à y reporter.

## Flux SSE

```nginx
location /api/events {
    proxy_pass http://127.0.0.1:1340;
    proxy_buffering off;          # sans lui, le flux est mis en tampon
    proxy_cache off;
    proxy_read_timeout 3600s;     # heartbeat 30 s — large marge
    proxy_send_timeout 3600s;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Sans `proxy_buffering off`, le client ne reçoit rien avant la fin du flux —
c'est-à-dire jamais.

## Endpoint interne du snapshot

```nginx
location ^~ /api/internal/ { deny all; return 404; }
```

À placer **avant** `location /api`, sinon le préfixe plus large capte la route.
`GET /api/internal/events-snapshot` ne doit jamais être exposé : son
rate-limit applicatif est neutralisé pour le trafic interne, ce `deny` est la
**seule** protection.

## État par environnement (relevé le 2026-08-07 — à revérifier sur l'hôte)

| | préproduction | production |
|---|---|---|
| `location /api/events` | en place | en place (2026-08-06) |
| `location ^~ /api/internal/` | en place | en place (2026-08-06) |
| `gzip off;` explicite | en place (2026-08-07) | à faire |
| `limit_conn` (dry-run) | en place (2026-08-07) | à faire |
| Vhost | `hub.preprod.latouchemusicale.com` | `hub.latouchemusicale.com` |
| Fichier à éditer | `sites-enabled/default` (fichier régulier) | `sites-available/hub.latouchemusicale.com.conf` (symlink) |

- `limit_conn_zone` va dans le bloc `http {}` de `nginx.conf` : posée dans un
  `server {}`, elle fait échouer `nginx -t`.
- `limit_conn` suppose que `$binary_remote_addr` est l'IP du client final. Le
  jour où un CDN est introduit, configurer `set_real_ip_from` + `real_ip_header`
  **avant**, sinon toutes les connexions sont comptées sur les IP de l'edge.
