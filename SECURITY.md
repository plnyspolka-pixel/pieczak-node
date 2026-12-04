# Security

Please report a security problem privately: open the **Security** tab of this repository and choose
**Report a vulnerability**. Do not open a public issue for it.

What matters most here:

- a job that runs without a valid signature from the pinned pool key, or after it expired, or twice;
- any way to make a node spend more than its owner's `DAILY_NEURONS`;
- any way to make a node run a model, a task or data it should refuse;
- anything on the status page that could run a script or load an outside resource.

A node holds no secrets: no API key, token or password is stored in it or sent by it.
If you find one in this repository, that is a bug worth reporting too.
