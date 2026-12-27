# Use an Object Relational Mapping (ORM) Library

## Status

Denied.

## Context

ORMs provide a convenient and consistent data layer between the repository layer and underlying databases.

## Decision

The benefits of leveraging an ORM are minor. The SQLite database is used as a read-only data store. Introducing the complexities on an ORM does not provide value.

The same holds for the user and message documents in Cosmos DB. A small query builder once generated most of those queries, but it covered only equality filters, so the others were written by hand beside it. It was removed in favor of SQL throughout.

## Consequences

Interactions with the SQLite database are done using SQL.

Queries to Cosmos DB are also written as SQL, passed as `{ query, parameters }`. Values from outside the code are always passed as parameters, never concatenated into the query text: no builder does that for the author.

## References

* [Why you should avoid ORMs (with examples in Node.js)](https://blog.logrocket.com/why-you-should-avoid-orms-with-examples-in-node-js-e0baab73fa5/)
