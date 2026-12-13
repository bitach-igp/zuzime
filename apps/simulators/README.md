# apps/simulators

Stateful simulator host with a control panel for every port (T-0009). One instance of each
simulator from `@zuz/ports`, one shared advanceable clock, bound in a `ProviderRegistry` for
US and IL in `sim` mode.

```
SIMULATOR_PORT=4010 APP_ENV=development DATABASE_URL=postgres://x PROVIDER_MODE_DEFAULT=sim \
  pnpm --filter @zuz/simulators start
```

| Endpoint | What |
|---|---|
| `GET /` | HTML control panel: fixtures and hooks per port, clock controls |
| `GET /ports` | The port catalogue with `running` per port |
| `GET /ports/{capability}` | Fixtures, hooks and the current binding |
| `POST /ports/{capability}/hooks/{hook}` | Run a control hook (e.g. `billing/failInvoice`, `kyc/decide`); JSON body = hook args |
| `POST /clock/advance` | `{ "ms": 60000 }` moves every simulator's clock |
| `GET /health` | Clock and start time |

Hook results are bigint-safe JSON (Money minor units as strings). The host boots only when
`APP_ENV` is development, test or preview (T-0025); `NODE_ENV` is Node's own flag and plays no part.
