import { buildImagePreviewUrl } from "@t3tools/client-runtime/file-preview";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Pressable, View } from "react-native";
import { Image } from "expo-image";
import { assetImageSource } from "../../lib/assetImageSource";
import { useImageTransfer } from "../../lib/useImageTransfer";

import { useBarOverlap } from "../../components/ui/useBarInset";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useMediaActions } from "../../state/mediaActions";
import { type MediaActionsSource } from "../../lib/mediaActionsSource";
import { MediaActionsMenu } from "../../components/MediaActionsMenu";

function ResolvedWorkspaceFileImagePreview(props: {
  readonly accessibilityLabel: string;
  readonly uri: string;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly fileRevision?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly actionsSource?: MediaActionsSource | undefined;
}) {
  const gt = useGT();
  const barOverlap = useBarOverlap();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [previewFailedUri, setPreviewFailedUri] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const sourceIdentifier = useId();
  const mediaActions = useMediaActions(props.actionsSource);
  const resolvePreviewUri = () =>
    buildImagePreviewUrl(props.uri, {
      maxWidth: 1280,
      name: props.accessibilityLabel,
      mimeType: props.actionsSource?.mimeType,
      environmentId: props.environmentId,
      sizeBytes: props.sizeBytes,
    });
  const [previewChoice, setPreviewChoice] = useState(() => ({
    uri: props.uri,
    previewUri: resolvePreviewUri(),
  }));
  if (previewChoice.uri !== props.uri) {
    setPreviewChoice({ uri: props.uri, previewUri: resolvePreviewUri() });
  }
  const previewUri = previewChoice.previewUri;
  const usingPreview = previewUri !== props.uri && previewFailedUri !== props.uri;
  const resolvedUri = usingPreview ? previewUri : props.uri;
  const transfer = useImageTransfer(resolvedUri, props.environmentId);
  const assetResource =
    props.actionsSource && "resource" in props.actionsSource
      ? props.actionsSource.resource
      : undefined;
  const imageSource =
    props.environmentId && assetResource
      ? assetImageSource(props.environmentId, assetResource, resolvedUri, props.fileRevision, {
          variant: usingPreview ? "p1280" : "orig",
        })
      : { uri: resolvedUri };

  return (
    <View className="relative flex-1 bg-subtle" style={{ marginTop: barOverlap }}>
      <MediaActionsMenu media={mediaActions} style={{ flex: 1 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open full-screen preview of ${{ name: props.accessibilityLabel }}`}
          accessibilityHint={
            mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
          }
          disabled={loadError !== null}
          className="flex-1 p-4 active:bg-subtle-strong"
          onPress={() =>
            setPreview({
              kind: "image",
              uri: props.uri,
              name: props.accessibilityLabel,
              sourceIdentifier,
              actionsSource: props.actionsSource,
            })
          }
        >
          <PresentationSource identifier={sourceIdentifier} style={{ flex: 1 }}>
            <Image
              accessible={false}
              source={imageSource}
              style={{ width: "100%", height: "100%" }}
              contentFit="contain"
              cachePolicy="memory-disk"
              onLoadStart={() => {
                transfer.reset();
                setLoadError(null);
              }}
              onProgress={transfer.onProgress}
              onLoad={transfer.onLoad}
              onError={(event) => {
                if (usingPreview) {
                  setPreviewFailedUri(props.uri);
                  return;
                }
                setLoadError(event.error || gt`The image could not be rendered.`);
              }}
            />
          </PresentationSource>
        </Pressable>
      </MediaActionsMenu>
      {loadError !== null ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center bg-card px-6"
        >
          <EmptyState title={gt`Image unavailable`} detail={loadError} />
        </View>
      ) : null}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

export function WorkspaceFileImagePreview(props: {
  readonly accessibilityLabel: string;
  readonly uri: string | null;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly fileRevision?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly actionsSource?: MediaActionsSource | undefined;
}) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing image preview...`} background="card" />;
  }

  return (
    <ResolvedWorkspaceFileImagePreview
      accessibilityLabel={props.accessibilityLabel}
      uri={props.uri}
      environmentId={props.environmentId}
      fileRevision={props.fileRevision}
      sizeBytes={props.sizeBytes}
      actionsSource={props.actionsSource}
    />
  );
}
