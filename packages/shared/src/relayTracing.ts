import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

/**
 * Haven Connect work used to export its spans to a hosted trace store. Nothing
 * exports them now: no tracer is ever installed here, so
 * {@link withRelayClientTracing} and {@link withLocalTracing} leave work on the
 * local tracer. They stay so relay call sites keep one place to change.
 */
export class RelayClientTracer extends Context.Reference(
  "@t3tools/shared/relayTracing/RelayClientTracer",
  {
    defaultValue: () => Option.none<Tracer.Tracer>(),
  },
) {}

/**
 * The tracer that was active before relay tracing took over, so work nested
 * inside a relay span can return to it.
 */
class LocalTracer extends Context.Reference("@t3tools/shared/relayTracing/LocalTracer", {
  defaultValue: () => Option.none<Tracer.Tracer>(),
}) {}

/**
 * Exports every span `effect` creates through the product tracer. Use it only
 * around Haven Connect work; wrap local work inside it with
 * {@link withLocalTracing} so it stays off the product tracer.
 */
export const withRelayClientTracing = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  RelayClientTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (tracer) =>
          Tracer.Tracer.pipe(
            Effect.flatMap((local) =>
              effect.pipe(
                Effect.provideService(Tracer.Tracer, tracer),
                Effect.provideService(LocalTracer, Option.some(local)),
              ),
            ),
          ),
      }),
    ),
  );

/**
 * Runs `effect` on the tracer that was active outside relay tracing. Its spans
 * stay in the local trace and are never exported, so a relay span can time the
 * work without shipping what the user's machine did to answer it.
 */
export const withLocalTracing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  LocalTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (local) => effect.pipe(Effect.provideService(Tracer.Tracer, local)),
      }),
    ),
  );
