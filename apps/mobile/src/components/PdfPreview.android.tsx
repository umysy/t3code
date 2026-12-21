import { FilePasswordPrompt } from "../features/files/FilePasswordPrompt";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AsyncResult } from "effect/reactivity";
import { msg, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import Pdf from "react-native-pdf-jsi";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import {
  evictPdfPreviewCache,
  pdfInitialPage,
  pdfLinkUrl,
  preparePdfFirstPagePreview,
  preparePdfPreview,
  type PdfPreviewCacheIdentity,
} from "../lib/pdfPreview";
import { m } from "../i18n/messages";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { ControlPill } from "./ui/ControlPill";
import type { PdfPreviewProps } from "./PdfPreview";

function serializePdfAcquireKey(
  uri: string,
  cacheIdentity: PdfPreviewCacheIdentity | null | undefined,
): string {
  if (!cacheIdentity) return JSON.stringify([uri]);
  return JSON.stringify([
    uri,
    cacheIdentity.environmentId,
    cacheIdentity.resourceKey,
    cacheIdentity.fileRevision ?? null,
    cacheIdentity.immutable === true,
  ]);
}

function parsePdfAcquireKey(key: string): {
  readonly uri: string;
  readonly cacheIdentity: PdfPreviewCacheIdentity | null;
} {
  const parsed = JSON.parse(key) as
    | [string]
    | [string, PdfPreviewCacheIdentity["environmentId"], string, string | null, boolean];
  if (parsed.length === 1) return { uri: parsed[0], cacheIdentity: null };
  return {
    uri: parsed[0],
    cacheIdentity: {
      environmentId: parsed[1],
      resourceKey: parsed[2],
      ...(parsed[3] !== null ? { fileRevision: parsed[3] } : {}),
      ...(parsed[4] ? { immutable: true } : {}),
    },
  };
}

function makePdfAcquireAtom<A extends { readonly dispose: () => void }>(
  label: string,
  loader: (
    uri: string,
    signal: AbortSignal,
    cacheIdentity?: PdfPreviewCacheIdentity | null,
  ) => Promise<A | null>,
) {
  return Atom.family((key: string) => {
    const { uri, cacheIdentity } = parsePdfAcquireKey(key);
    return Atom.make(
      // The downloaded copy lives as long as a viewer reads it; Retry refreshes the atom,
      // which closes the scope and discards the copy before downloading again. Acquisition
      // stays interruptible so closing the viewer aborts the download.
      Effect.acquireRelease(
        Effect.tryPromise({
          try: (signal) => {
            const prepared = loader(uri, signal, cacheIdentity);
            // An interrupt can land after the copy exists but before acquireRelease owns it.
            signal.addEventListener("abort", () => {
              void prepared.then(
                (file) => file?.dispose(),
                () => undefined,
              );
            });
            return prepared;
          },
          catch: (cause) =>
            cause instanceof Error
              ? (errorDisplayMessage(cause, m) ?? cause.message)
              : m(msg("The PDF could not be loaded.")),
        }).pipe(
          Effect.filterOrElse(
            (file) => file !== null,
            () => Effect.interrupt,
          ),
          Effect.interruptible,
        ),
        (file) => Effect.sync(file.dispose),
      ),
    ).pipe(Atom.withLabel(`${label}:${uri}`));
  });
}

const preparedPdfPreviewAtom = makePdfAcquireAtom(
  "android-pdf-first-page-preview",
  preparePdfFirstPagePreview,
);
const preparedFullPdfAtom = makePdfAcquireAtom("android-pdf-preview", preparePdfPreview);
const noFullPdfAtom = Atom.make(
  AsyncResult.initial<{ readonly uri: string; readonly dispose: () => void }, string>(),
).pipe(Atom.withLabel("android-pdf-preview:none"));

export function PdfPreview(props: PdfPreviewProps) {
  // A retry can mint a URL on the connection's current address; a new opening URI replaces it.
  const [retried, setRetried] = useState<{ readonly from: string; readonly uri: string } | null>(
    null,
  );
  const sourceUri = props.uri;
  const isRetried = retried?.from === sourceUri;
  const uri = isRetried ? retried.uri : sourceUri;
  return (
    <PdfPreviewSession
      key={uri}
      uri={uri}
      cacheIdentity={isRetried ? null : (props.cacheIdentity ?? null)}
      refreshUri={props.refreshUri}
      onRefreshedUri={(next) => setRetried({ from: sourceUri, uri: next })}
    />
  );
}

function PdfPreviewSession(props: {
  readonly uri: string;
  readonly cacheIdentity: PdfPreviewCacheIdentity | null;
  readonly refreshUri: PdfPreviewProps["refreshUri"];
  readonly onRefreshedUri: (uri: string) => void;
}) {
  const gt = useGT();
  const acquireKey = serializePdfAcquireKey(props.uri, props.cacheIdentity);
  const previewAtom = preparedPdfPreviewAtom(acquireKey);
  const previewResult = useAtomValue(previewAtom);
  const refreshPreview = useAtomRefresh(previewAtom);
  const previewFile =
    previewResult._tag === "Success" && !previewResult.waiting ? previewResult.value : null;

  const page = previewFile?.kind === "page" ? previewFile : null;
  const [paintedPreview, setPaintedPreview] = useState<typeof page>(null);
  const [failedPreview, setFailedPreview] = useState<typeof page>(null);
  const needsFullUpgrade = page !== null && (paintedPreview === page || failedPreview === page);
  const fullAtom = needsFullUpgrade ? preparedFullPdfAtom(acquireKey) : noFullPdfAtom;
  const fullResult = useAtomValue(fullAtom);
  const refreshFull = useAtomRefresh(fullAtom);
  const full =
    needsFullUpgrade && fullResult._tag === "Success" && !fullResult.waiting
      ? fullResult.value
      : previewFile?.kind === "full"
        ? previewFile
        : null;
  const [paintedFull, setPaintedFull] = useState<typeof full>(null);
  const [unrenderable, setUnrenderable] = useState<typeof full>(null);

  const [retrying, setRetrying] = useState(false);
  const closed = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retry that settles after the viewer closes must not start another download
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const retry = async () => {
    setRetrying(true);
    evictPdfPreviewCache(props.uri, props.cacheIdentity);
    const next = await props.refreshUri?.().catch(() => null);
    if (closed.current) return;
    setRetrying(false);
    if (next && next !== props.uri) props.onRefreshedUri(next);
    else {
      refreshPreview();
      if (needsFullUpgrade) refreshFull();
    }
  };

  const fullError =
    needsFullUpgrade && fullResult._tag === "Failure" && !fullResult.waiting
      ? Option.getOrElse(AsyncResult.error(fullResult), () => gt`The PDF could not be loaded.`)
      : null;

  const [challenge, setChallenge] = useState<{ file: unknown; incorrect: boolean } | null>(null);
  const [attempt, setAttempt] = useState<{ file: unknown; password: string } | null>(null);
  const error =
    full !== null && unrenderable === full
      ? gt`The PDF could not be rendered. It may be damaged.`
      : fullError !== null
        ? fullError
        : previewResult._tag === "Failure" && !previewResult.waiting
          ? Option.getOrElse(
              AsyncResult.error(previewResult),
              () => gt`The PDF could not be loaded.`,
            )
          : null;
  const showPreview =
    page !== null && failedPreview !== page && (full === null || paintedFull !== full);

  if (error && !retrying) {
    return (
      <View className="flex-1 gap-4 bg-card">
        <FilePreviewNotice title={gt`Could not load PDF`}>{error}</FilePreviewNotice>
        <View className="items-center">
          <ControlPill label={gt`Try again`} variant="pill" onPress={() => void retry()} />
        </View>
      </View>
    );
  }
  if ((!showPreview && full === null) || retrying)
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;

  // Android reports the first page after drawing its bitmap. Keep the preview above the full viewer until then.
  const waitingForPage = showPreview ? paintedPreview !== page : paintedFull !== full;

  return (
    <View className="flex-1 bg-card">
      {showPreview ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute inset-x-0 top-0 z-10 h-1 bg-primary/35"
        />
      ) : null}
      {challenge !== null && challenge.file === full ? (
        <FilePasswordPrompt
          incorrect={challenge.incorrect}
          onSubmit={(password) => {
            setAttempt({ file: full, password });
            setChallenge(null);
          }}
        />
      ) : (
        <>
          {full !== null && (
            <Pdf
              key={full.uri}
              password={attempt?.file === full ? attempt.password : undefined}
              onPasswordRequired={({ incorrect }) => {
                setAttempt(null);
                setChallenge({ file: full, incorrect });
              }}
              source={{ uri: full.uri }}
              initialPage={pdfInitialPage(props.uri) - 1}
              enableAnnotationRendering
              enableDoubleTapZoom
              onLinkPress={({ url: href }) => {
                const url = pdfLinkUrl(href, props.uri);
                if (url !== null) void tryOpenExternalUrl(url, "file-preview");
              }}
              onPageChange={() => setPaintedFull(full)}
              onError={() => setUnrenderable(full)}
              style={{ flex: 1, width: "100%" }}
            />
          )}
          {showPreview && (
            <View className="absolute inset-0 bg-card" pointerEvents="none">
              <Pdf
                key={page.uri}
                source={{ uri: page.uri }}
                initialPage={0}
                enableAnnotationRendering
                onPageChange={() => setPaintedPreview(page)}
                onPasswordRequired={() => setFailedPreview(page)}
                onError={() => setFailedPreview(page)}
                style={{ flex: 1, width: "100%" }}
              />
            </View>
          )}
          {waitingForPage && (
            <View className="absolute inset-0">
              <FilePreviewLoading message={gt`Loading PDF...`} background="card" />
            </View>
          )}
        </>
      )}
    </View>
  );
}
