# @hargeness/interface-cli

Call `await terminal(agent, { session, scope, principal, once: 'Hello' })` from a trusted host. Omit `once` for interactive or piped input. The host owns agent shutdown.

The preview requests only pure tools. Results go to stdout, usage and failures to stderr. Exit codes are 0 for a displayed answer, 1 for failure, 2 for invalid setup or input, and 130 for an interrupt. The standalone confirmation helper requires a TTY and an explicit APPROVE response.
