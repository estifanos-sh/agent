import { defineComponent } from "convex/server";

// Keep the published declaration compatible with the minimum supported Convex
// version instead of emitting the latest ComponentDefinition generic arity.
const component: ReturnType<typeof defineComponent> = defineComponent("agent");

export default component;
