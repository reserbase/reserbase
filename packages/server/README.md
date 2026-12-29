# @reserbase/server

REST routing, OpenAPI, authorization and booking services for Reserbase.

```sh
npm install @reserbase/server
```

Import `createReserbaseBookingHost` from `@reserbase/server/booking-host` when your application owns identity and the catalog. Use the full server to expose administration, delivery and identity operations.

Keep all `@reserbase/*` packages on the same release. See the [integration guide](https://github.com/reserbase/reserbase/blob/main/docs/en/booking-host.md) and [installation requirements](https://github.com/reserbase/reserbase/blob/main/INSTALLATION.md) for host setup.

[Apache-2.0](https://github.com/reserbase/reserbase/blob/main/LICENSE)
