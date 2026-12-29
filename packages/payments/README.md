# @reserbase/payments

Payment and refund provider contracts and a reference provider for Reserbase.

```sh
npm install @reserbase/payments
```

The reference provider keeps simulated transactions in memory for tests and examples. Use a provider with durable transaction state when payment or refund work must survive a restart or run across multiple processes.

Keep all `@reserbase/*` packages on the same release. See the [integration guide](https://github.com/reserbase/reserbase/blob/main/docs/en/building-a-reservation-product.md) and [installation requirements](https://github.com/reserbase/reserbase/blob/main/INSTALLATION.md) for host setup.

[Apache-2.0](https://github.com/reserbase/reserbase/blob/main/LICENSE)
