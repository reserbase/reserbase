# @reserbase/sdk

TypeScript clients for the Reserbase REST API and customer booking host.

```sh
npm install @reserbase/sdk
```

Use `createReserbaseBookingClient` with the customer booking host. For the full REST API, supply the absolute API base URL of your deployment.

```ts
import { createReserbaseClient } from "@reserbase/sdk"

const api = createReserbaseClient({ baseUrl: "http://localhost:3000/api/reserbase/v1" })
const response = await api.diagnosticsLiveness()
console.log(response.status)
```

Keep all `@reserbase/*` packages on the same release. See the [integration guide](https://github.com/reserbase/reserbase/blob/main/docs/en/booking-host.md) and [installation requirements](https://github.com/reserbase/reserbase/blob/main/INSTALLATION.md) for host setup.

[Apache-2.0](https://github.com/reserbase/reserbase/blob/main/LICENSE)
