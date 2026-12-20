# C6 schemas

One JSON file per request body or response a route in `agent/agentd/route_registry.py` names (`request=`, `response=`).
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
| `examples` | at least one real value, at the top level; tests check that each fits |

A schema with none of these keywords (`{}`) accepts any value.
Routes that have no schema yet are listed in `../undeclared.json`; a new route needs its schemas instead of a line there.
