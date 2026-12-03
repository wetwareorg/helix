# `seal-page` — join a checked append

The sealer is an internal Worker. It does not have a public route. It receives
checked candidates through the endpoint's service binding, not from readers.

`Store.dahJoin` validates the candidate against the union with the current page.
The optional client delta commitment names the full candidate. The returned
108-byte git/1 step names the current head, the delta containing only missing
keys, and the joined head. A delta may refer to vertices already in the current
graph. The per-page atomic write publishes claims and root together; it never
compares a writer's parent against the latest head. Retrying with fresh postage
can yield an empty graph delta without changing the root.
