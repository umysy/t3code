import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
export const Route = createFileRoute("/_chat/factory")({
  component: lazyRouteComponent(() => import("../fork/factory/FactoryPage"), "FactoryPage"),
});
