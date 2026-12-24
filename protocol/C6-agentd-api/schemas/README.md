# C6 schemas

One JSON file per request body or response a route in `agent/agentd/route_registry.py` names (`request=`, `response=`),
and per part that several of them share by `$ref`. A route names a `response` only when a page or the shell reads its reply.
`python3 -I protocol/tools/gen_routes.py --write` turns them into the web's types and agentd's request checks;
agentd answers a body that does not fit its route's `request` schema with 400 `{"error": "invalid_payload", "path": …}`.

A schema uses only this subset of JSON Schema (`agent/agentd/infra/schema.py` refuses any other keyword):

| Keyword | Meaning |
| --- | --- |
| `type` | `object`, `array`, `string`, `number`, `integer`, `boolean`, `null`, or a list of them (`["string", "null"]` for nullable) |
| `properties` | the schema of each named key of an object |
| `required` | the keys an object must have |
| `additionalProperties` | `false`: no other keys; a schema: every other key's value (a map); absent: other keys are free |
| `items` | the schema of every array item |
| `enum` | the value is one of these |
| `const` | the value is exactly this |
| `anyOf` | the value fits at least one of these schemas (unions) |
| `examples` | real values, at the top level: of each request, which the tests send to its route, and of what a page reads with `GET` |
| `description` `default` | text or a value for a model or a reader; they check nothing |
| `minimum` `maximum` `exclusiveMinimum` | a number's bounds |
| `minLength` `maxLength` | a string's length in characters |
| `maxBytes` | (this project's) a string's length in UTF-8 bytes, without a NUL: the renderer keeps it as a C string of that size |
| `contentEncoding` | `base64`: the string is standard base64, padded |
| `pattern` | a regular expression the string matches somewhere (anchor it with `^…$`); write only what Python's `re` and ECMAScript read alike |
| `minItems` `maxItems` `uniqueItems` | an array's length, and that no two items are equal |
| `prefixItems` | the schemas of an array's first items in order (a tuple), `items` the rest |
| `maxProperties` `propertyNames` | a map's size, and the schema every key fits |
| `dependentRequired` | `{"a": ["b"]}`: an object with `a` has `b` too |
| `x-capability` | (this project's) a capability the sender's hello must list when its message holds this place |
| `$ref` | a JSON file relative to the one naming it, or a part of it as `file.json#/properties/<name>`, read by `schema.load` in its place; keywords beside it replace its own, but `properties` and `required` join it. C12's `ops.json` refers to its own `types` as `#/types/<name>` |

A schema with none of these keywords (`{}`) accepts any value; the schema `false` accepts none, which as a property's schema
says the key is absent.
The message definitions of C3, C1 and C2 (`protocol/<contract>/messages/`) use the same subset.
