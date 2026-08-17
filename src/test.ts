import type { TestConvex } from "convex-test";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import schema from "./component/schema.js";

const modules = {
  "./component/_generated/api.js": () => import("./component/_generated/api.js"),
  "./component/apiKeys.js": () => import("./component/apiKeys.js"),
  "./component/files.js": () => import("./component/files.js"),
  "./component/messages.js": () => import("./component/messages.js"),
  "./component/runs.js": () => import("./component/runs.js"),
  "./component/streams.js": () => import("./component/streams.js"),
  "./component/threadLifecycle.js": () =>
    import("./component/threadLifecycle.js"),
  "./component/threads.js": () => import("./component/threads.js"),
  "./component/users.js": () => import("./component/users.js"),
  "./component/vector/index.js": () => import("./component/vector/index.js"),
};

/**
 * Register the component with the test convex instance.
 * @param t - The test convex instance, e.g. from calling `convexTest`.
 * @param name - The name of the component, as registered in convex.config.ts.
 */
export function register<
  Schema extends SchemaDefinition<GenericSchema, boolean>,
>(t: TestConvex<Schema>, name: string = "agent") {
  t.registerComponent(name, schema, modules);
}
export default { register, schema, modules };
