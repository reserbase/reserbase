# @reserbase/core

Reservation rules, scheduling, authorization and booking state transitions for Reserbase.

```sh
npm install @reserbase/core
```

Use the domain types and validation functions in a host that composes Reserbase services. For an HTTP booking API backed by transactional storage, use `@reserbase/server/booking-host` with the TypeORM adapter.

Keep all `@reserbase/*` packages on the same release. See the [integration guide](https://github.com/reserbase/reserbase/blob/main/docs/en/booking-host.md) and [installation requirements](https://github.com/reserbase/reserbase/blob/main/INSTALLATION.md) for host setup.

[Apache-2.0](https://github.com/reserbase/reserbase/blob/main/LICENSE)
