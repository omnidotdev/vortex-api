/**
 * Never return an integration's stored config through GraphQL.
 *
 * The config holds the integration's credentials (sealed at rest by
 * IntegrationEncryption), and every member of the workspace can read the
 * integration. The runtime reads the config straight from the database, so
 * GraphQL has no reason to return it: the field resolves to an empty object
 * for everyone. It stays in the schema, rather than being removed, because
 * vortex-app's `Integration` document still selects it (and never reads it);
 * once that selection is dropped the field can be removed with `-select`
 */

import { EXPORTABLE } from "graphile-export";
import { constant } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

const IntegrationConfigRedactionPlugin = wrapPlans({
  Integration: {
    config: EXPORTABLE((constant) => () => constant({}), [constant]),
  },
});

export default IntegrationConfigRedactionPlugin;
