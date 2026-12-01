import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileDiff } from "@pierre/diffs/react";
import { parsePatchFiles } from "@pierre/diffs";
import type { DiffLineAnnotation, FileDiffMetadata } from "@pierre/diffs";
import {
  MessageSquare,
  Columns2,
  Rows3,
  Settings2,
  ArrowUp,
  Check,
  Eye,
  Bot,
  UserCheck,
  Ban,
  ChevronUp,
  ChevronDown,
  ListTree,
  BookOpenText,
  Code2,
} from "lucide-react";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Logo } from "../ui/Logo";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { cn } from "../../lib/utils";
import { countCommentFlow } from "../../comment-flow";
import {
  CommentBubble,
  DraftCommentBubble,
  InlineCommentForm,
  type ManualComment,
} from "./annotations";
import { RewriteBar, RewriteCard } from "./RewriteCard";
import type {
  AgentDraftComment,
  AgentDraftCommentDecision,
  ResolvedRewriteBlock,
  ReviewComment,
  ReviewSide,
  ReviewSubmission,
} from "../../../core/types";
import { rewriteCoverage } from "../../../core/split";
import { segmentPatch, type PatchSegment } from "../../../core/segment";

const DIFF_STYLE_STORAGE_KEY = "codefree-review-helper:review:diff-style";
const DIFF_WRAP_STORAGE_KEY = "codefree-review-helper:review:diff-wrap";
const READING_MODE_STORAGE_KEY = "codefree-review-helper:review:reading-mode";
const SIDEBAR_WIDTH_STORAGE_KEY = "codefree-review-helper:review:sidebar-width";

const SIDEBAR_MIN = 240;
const SIDEBAR_MAX = 720;
const SIDEBAR_DEFAULT = 320;

type ReadingMode = "rewrite" | "code";

export interface SubPatch {
  index: number;
  description: string;
  diff: string;
  draftComments: AgentDraftComment[];
  /** Experimental: equivalent re-expressions shown in place of the code. */
  rewrites?: ResolvedRewriteBlock[];
  /** Read-only placeholder group kind: "sdd" (SDD spec docs) or "generic" (lock/editor config). */
  referenceKind?: "sdd" | "generic";
  /** Read-only placeholder group: files listed for completeness, not reviewed. */
  referenceFiles?: { file: string; add: number; del: number }[];
}

export interface ReviewHelperProps {
  patches: SubPatch[];
  onSubmit?: (submission: ReviewSubmission) => void | Promise<void>;
}

type CommentEntry = { comment: ManualComment; globalIndex: number };

type AnnotationMeta =
  | {
      kind: "comment";
      comment: ManualComment;
      commentIndex: number;
      globalIndex: number;
    }
  | { kind: "draft"; draft: AgentDraftCommentDecision }
  | { kind: "pending" };

type NoteMeta = Extract<AnnotationMeta, { kind: "comment" | "draft" }>;

function annotationDomId(meta: NoteMeta): string {
  return meta.kind === "comment" ? `manual-${meta.globalIndex}` : `draft-${meta.draft.id}`;
}

/** A comment or agent draft, wherever it shows: under a diff line or a rewrite. */
function Note({
  meta,
  onDeleteComment,
  onSetDraftStatus,
}: {
  meta: NoteMeta;
  onDeleteComment: (commentIndex: number) => void;
  onSetDraftStatus: (draftId: string, status: AgentDraftCommentDecision["status"]) => void;
}) {
  return (
    <div className="annotation-anchor" data-annotation-id={annotationDomId(meta)}>
      {meta.kind === "draft" ? (
        <DraftCommentBubble
          draft={meta.draft}
          onSetStatus={(status) => onSetDraftStatus(meta.draft.id, status)}
        />
      ) : (
        <CommentBubble comment={meta.comment} onDelete={() => onDeleteComment(meta.commentIndex)} />
      )}
    </div>
  );
}

/** The comments and drafts of a file that pass `includes`, in line order. */
function notesOf(
  fileName: string,
  commentEntries: CommentEntry[],
  draftComments: AgentDraftCommentDecision[],
  includes: (side: ReviewSide, line: number) => boolean,
): { side: ReviewSide; line: number; meta: NoteMeta }[] {
  const notes: { side: ReviewSide; line: number; meta: NoteMeta }[] = [];
  commentEntries.forEach((entry, i) => {
    const { file, side, line } = entry.comment;
    if (file !== fileName || !includes(side, line)) return;
    notes.push({
      side,
      line,
      meta: {
        kind: "comment",
        comment: entry.comment,
        commentIndex: i,
        globalIndex: entry.globalIndex,
      },
    });
  });
  for (const draft of draftComments) {
    if (draft.file !== fileName || !includes(draft.side, draft.line)) continue;
    notes.push({ side: draft.side, line: draft.line, meta: { kind: "draft", draft } });
  }
  return notes;
}

const everyLine = () => true;

function inSegment(segment: PatchSegment, side: ReviewSide, line: number): boolean {
  const range = side === "additions" ? segment.additions : segment.deletions;
  return range !== undefined && line >= range[0] && line <= range[1];
}

/**
 * Rewrite mode renders a file in segments, each parsed as a patch of its own:
 * the first hunk follows the previous segment, not the file start, so only
 * the lines in between count as collapsed before it.
 */
function withGapBefore(file: FileDiffMetadata, gap: number): FileDiffMetadata {
  const first = file.hunks[0];
  if (!first) return file;
  const shift = gap - first.collapsedBefore;
  return {
    ...file,
    splitLineCount: file.splitLineCount + shift,
    unifiedLineCount: file.unifiedLineCount + shift,
    hunks: file.hunks.map((hunk, k) => ({
      ...hunk,
      collapsedBefore: k === 0 ? gap : hunk.collapsedBefore,
      splitLineStart: hunk.splitLineStart + shift,
      unifiedLineStart: hunk.unifiedLineStart + shift,
    })),
  };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function buildSubmission(
  manualComments: ManualComment[],
  draftComments: AgentDraftCommentDecision[],
  rewriteExpansions: Set<string>,
): ReviewSubmission {
  const acceptedDraftComments: ReviewComment[] = draftComments
    .filter((draft) => draft.status === "accepted")
    .map((draft) => ({
      sub: draft.sub,
      file: draft.file,
      line: draft.line,
      side: draft.side,
      body: draft.body,
      source: "agent",
      draftId: draft.id,
    }));

  return {
    comments: [...manualComments, ...acceptedDraftComments],
    draftComments,
    ...(rewriteExpansions.size > 0 && { rewriteExpansions: [...rewriteExpansions] }),
  };
}

function countDraftStatuses(draftComments: AgentDraftCommentDecision[]) {
  return draftComments.reduce(
    (acc, draft) => {
      acc.total += 1;
      acc[draft.status] += 1;
      return acc;
    },
    { total: 0, pending: 0, accepted: 0, rejected: 0 },
  );
}

function CommentStatusCard({
  title,
  counts,
  compact = false,
  minimal = false,
}: {
  title: string;
  counts: ReturnType<typeof countCommentFlow>;
  compact?: boolean;
  minimal?: boolean;
}) {
  if (counts.totalDrafts === 0) return null;

  const includedWidth =
    counts.totalDrafts > 0 ? `${(counts.included / counts.totalDrafts) * 100}%` : "0%";
  const pendingWidth =
    counts.totalDrafts > 0 ? `${(counts.pending / counts.totalDrafts) * 100}%` : "0%";
  const omittedWidth =
    counts.totalDrafts > 0 ? `${(counts.omitted / counts.totalDrafts) * 100}%` : "0%";

  if (compact) {
    return (
      <div
        title={`${title}：已接受 ${counts.included}，待定 ${counts.pending}，已拒绝 ${counts.omitted}`}
      >
        <div className="comment-progress-track overflow-hidden rounded-full">
          {counts.totalDrafts > 0 ? (
            <>
              {counts.included > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-included"
                  style={{ width: includedWidth }}
                />
              )}
              {counts.pending > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-pending"
                  style={{ width: pendingWidth }}
                />
              )}
              {counts.omitted > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-omitted"
                  style={{ width: omittedWidth }}
                />
              )}
            </>
          ) : (
            <div className="comment-progress-empty" />
          )}
        </div>
      </div>
    );
  }

  if (minimal) {
    return (
      <div title={`已接受 ${counts.included}，待定 ${counts.pending}，已拒绝 ${counts.omitted}`}>
        <div className="comment-progress-track overflow-hidden rounded-full">
          {counts.totalDrafts > 0 ? (
            <>
              {counts.included > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-included"
                  style={{ width: includedWidth }}
                />
              )}
              {counts.pending > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-pending"
                  style={{ width: pendingWidth }}
                />
              )}
              {counts.omitted > 0 && (
                <div
                  className="comment-progress-segment comment-progress-segment-omitted"
                  style={{ width: omittedWidth }}
                />
              )}
            </>
          ) : (
            <div className="comment-progress-empty" />
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-2 text-[11px]">
          <span className="comment-progress-chip" title="已接受：将随提交发送">
            <span className="comment-progress-dot comment-progress-dot-included" />
            已接受 {counts.included}
          </span>
          <span className="comment-progress-chip" title="待定：尚未决策，不会随提交发送">
            <span className="comment-progress-dot comment-progress-dot-pending" />
            待定 {counts.pending}
          </span>
          <span className="comment-progress-chip" title="已拒绝：不会发送">
            <span className="comment-progress-dot comment-progress-dot-omitted" />
            已拒绝 {counts.omitted}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[11px] uppercase tracking-wide text-muted-foreground">{title}</span>
        <span className="font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground">
          {counts.totalDrafts} 条草稿
        </span>
      </div>
      <div className="comment-progress-track mt-2 overflow-hidden rounded-full">
        {counts.totalDrafts > 0 ? (
          <>
            {counts.included > 0 && (
              <div
                className="comment-progress-segment comment-progress-segment-included"
                style={{ width: includedWidth }}
              />
            )}
            {counts.pending > 0 && (
              <div
                className="comment-progress-segment comment-progress-segment-pending"
                style={{ width: pendingWidth }}
              />
            )}
            {counts.omitted > 0 && (
              <div
                className="comment-progress-segment comment-progress-segment-omitted"
                style={{ width: omittedWidth }}
              />
            )}
          </>
        ) : (
          <div className="comment-progress-empty" />
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-2 text-[11px]">
        <span className="comment-progress-chip" title="已接受：将随提交发送">
          <span className="comment-progress-dot comment-progress-dot-included" />
          已接受 {counts.included}
        </span>
        <span className="comment-progress-chip" title="待定：尚未决策，不会随提交发送">
          <span className="comment-progress-dot comment-progress-dot-pending" />
          待定 {counts.pending}
        </span>
        <span className="comment-progress-chip" title="已拒绝：不会发送">
          <span className="comment-progress-dot comment-progress-dot-omitted" />
          已拒绝 {counts.omitted}
        </span>
      </div>
    </div>
  );
}

/** Rewrite state shared by all files of a sub-patch. */
interface RewriteContext {
  blocks: ResolvedRewriteBlock[];
  revealed: Set<string>;
  onToggle: (blockId: string) => void;
}

function DiffBody({
  fileDiff,
  includes = everyLine,
  commentEntries,
  draftComments,
  diffStyle,
  wrap,
  viewed,
  onAddComment,
  onDeleteComment,
  onSetDraftStatus,
}: {
  fileDiff: FileDiffMetadata;
  /** Lines this diff shows, when it is one segment of a file. */
  includes?: (side: ReviewSide, line: number) => boolean;
  commentEntries: CommentEntry[];
  draftComments: AgentDraftCommentDecision[];
  diffStyle: "unified" | "split";
  wrap: boolean;
  viewed: boolean;
  onAddComment: (comment: Omit<ManualComment, "sub" | "source">) => void;
  onDeleteComment: (commentIndex: number) => void;
  onSetDraftStatus: (draftId: string, status: AgentDraftCommentDecision["status"]) => void;
}) {
  const fileName = fileDiff.name;
  const [pendingLine, setPendingLine] = useState<{
    line: number;
    side: "additions" | "deletions";
  } | null>(null);

  const annotations: DiffLineAnnotation<AnnotationMeta>[] = useMemo(() => {
    const result: DiffLineAnnotation<AnnotationMeta>[] = notesOf(
      fileName,
      commentEntries,
      draftComments,
      includes,
    ).map(({ side, line, meta }) => ({ side, lineNumber: line, metadata: meta }));
    if (pendingLine) {
      result.push({
        side: pendingLine.side,
        lineNumber: pendingLine.line,
        metadata: { kind: "pending" },
      });
    }
    return result;
  }, [commentEntries, draftComments, fileName, includes, pendingLine]);

  const options = useMemo(
    () => ({
      theme: { dark: "github-dark", light: "github-light" } as const,
      diffStyle,
      overflow: (wrap ? "wrap" : "scroll") as "wrap" | "scroll",
      diffIndicators: "classic" as const,
      lineDiffType: "word" as const,
      // Force WASM Oniguruma. The default `shiki-js` engine has catastrophic
      // backtracking on Go struct tags + interface{} — see
      // https://github.com/shikijs/textmate-grammars-themes/issues/182
      preferredHighlighter: "shiki-wasm" as const,
      // Do not auto-expand unchanged regions on render: sub-patches are
      // partial diffs and @pierre/diffs throws without a loadDiffFiles
      // callback (not available in local render mode).
      expandUnchanged: false,
      enableGutterUtility: true,
      enableLineSelection: true,
      lineHoverHighlight: "both" as const,
      disableFileHeader: true,
      collapsed: viewed,
      onGutterUtilityClick: (range: { start: number; side?: string }) => {
        setPendingLine({
          line: range.start,
          side: (range.side as "additions" | "deletions") ?? "additions",
        });
      },
    }),
    [diffStyle, wrap, viewed],
  );

  const renderAnnotation = useCallback(
    (ann: DiffLineAnnotation<AnnotationMeta>) => {
      if (ann.metadata.kind === "pending") {
        return (
          <InlineCommentForm
            onSubmit={(body) => {
              onAddComment({
                file: fileName,
                line: ann.lineNumber,
                side: ann.side as "additions" | "deletions",
                body,
              });
              setPendingLine(null);
            }}
            onCancel={() => setPendingLine(null)}
          />
        );
      }

      return (
        <Note
          meta={ann.metadata}
          onDeleteComment={onDeleteComment}
          onSetDraftStatus={onSetDraftStatus}
        />
      );
    },
    [fileName, onAddComment, onDeleteComment, onSetDraftStatus],
  );

  return (
    <FileDiff
      fileDiff={fileDiff}
      options={options}
      lineAnnotations={annotations}
      renderAnnotation={renderAnnotation}
    />
  );
}

/**
 * A file in rewrite mode: code segments and rewrite cards in reading order.
 * A card replaces the code it stands for; expanding it shows that code under
 * a bar that switches back.
 */
function RewriteFlow({
  fileName,
  segments,
  rewrite,
  commentEntries,
  draftComments,
  diffStyle,
  wrap,
  onAddComment,
  onDeleteComment,
  onSetDraftStatus,
}: {
  fileName: string;
  segments: PatchSegment[];
  rewrite: RewriteContext;
  commentEntries: CommentEntry[];
  draftComments: AgentDraftCommentDecision[];
  diffStyle: "unified" | "split";
  wrap: boolean;
  onAddComment: (comment: Omit<ManualComment, "sub" | "source">) => void;
  onDeleteComment: (commentIndex: number) => void;
  onSetDraftStatus: (draftId: string, status: AgentDraftCommentDecision["status"]) => void;
}) {
  const diffs = useMemo(
    () =>
      segments.map((segment) =>
        withGapBefore(parsePatchFiles(segment.diff)[0]!.files[0]!, segment.gapBefore),
      ),
    [segments],
  );
  const includes = useMemo(
    () =>
      segments.map((segment) => (side: ReviewSide, line: number) => inSegment(segment, side, line)),
    [segments],
  );
  const blocks = useMemo(
    () => new Map(rewrite.blocks.map((block) => [block.id, block])),
    [rewrite.blocks],
  );
  // The card whose comment form is open.
  const [commenting, setCommenting] = useState<string | null>(null);

  return segments.map((segment, i) => {
    const block = segment.block ? blocks.get(segment.block) : undefined;
    if (block && !rewrite.revealed.has(block.id)) {
      // A comment on a rewrite lands on its first line, here or in this file.
      const anchor =
        block.anchor.file === fileName
          ? block.anchor
          : segment.additions
            ? { side: "additions" as const, line: segment.additions[0] }
            : { side: "deletions" as const, line: segment.deletions![0] };
      return (
        <RewriteCard
          key={i}
          block={block}
          lines={segment.changed}
          onShowCode={() => rewrite.onToggle(block.id)}
          onComment={() => setCommenting(block.id)}
        >
          {notesOf(fileName, commentEntries, draftComments, includes[i]!).map(({ meta }) => (
            <Note
              key={annotationDomId(meta)}
              meta={meta}
              onDeleteComment={onDeleteComment}
              onSetDraftStatus={onSetDraftStatus}
            />
          ))}
          {commenting === block.id && (
            <InlineCommentForm
              onSubmit={(body) => {
                onAddComment({ file: fileName, line: anchor.line, side: anchor.side, body });
                setCommenting(null);
              }}
              onCancel={() => setCommenting(null)}
            />
          )}
        </RewriteCard>
      );
    }
    return (
      <React.Fragment key={i}>
        {block && <RewriteBar block={block} onShowRewrite={() => rewrite.onToggle(block.id)} />}
        <DiffBody
          fileDiff={diffs[i]!}
          includes={includes[i]}
          commentEntries={commentEntries}
          draftComments={draftComments}
          diffStyle={diffStyle}
          wrap={wrap}
          viewed={false}
          onAddComment={onAddComment}
          onDeleteComment={onDeleteComment}
          onSetDraftStatus={onSetDraftStatus}
        />
      </React.Fragment>
    );
  });
}

function FileDiffView({
  fileDiff,
  rewrite,
  segments,
  commentEntries,
  draftComments,
  diffStyle,
  wrap,
  viewed,
  onAddComment,
  onDeleteComment,
  onSetDraftStatus,
  onToggleViewed,
}: {
  fileDiff: FileDiffMetadata;
  rewrite?: RewriteContext;
  /** In rewrite mode, the file cut into code and rewrite segments. */
  segments?: PatchSegment[];
  commentEntries: CommentEntry[];
  draftComments: AgentDraftCommentDecision[];
  diffStyle: "unified" | "split";
  wrap: boolean;
  viewed: boolean;
  onAddComment: (comment: Omit<ManualComment, "sub" | "source">) => void;
  onDeleteComment: (commentIndex: number) => void;
  onSetDraftStatus: (draftId: string, status: AgentDraftCommentDecision["status"]) => void;
  onToggleViewed: () => void;
}) {
  const diffSummary = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    fileDiff.hunks.forEach((hunk) => {
      additions += hunk.additionLines;
      deletions += hunk.deletionLines;
    });
    return { additions, deletions };
  }, [fileDiff.hunks]);

  return (
    <div
      className={cn(
        "animate-fade-in-up rounded-lg border shadow-[0_1px_3px_oklch(0/0/0/0.06)] transition-colors",
        viewed ? "border-border/30 bg-card/55" : "border-border/60 bg-transparent",
      )}
    >
      <div className="file-toolbar sticky top-0 z-20 flex items-center justify-between gap-3 px-3 py-2.5">
        <div className="min-w-0 flex items-center gap-3">
          <button
            onClick={onToggleViewed}
            className={cn(
              "flex size-[18px] shrink-0 items-center justify-center rounded border-2 transition-colors",
              viewed
                ? "border-primary bg-primary text-primary-foreground"
                : "border-muted-foreground bg-transparent",
            )}
            title={viewed ? "标记为未读" : "标记为已读"}
          >
            {viewed && <Check className="size-3" strokeWidth={3} />}
          </button>
          <div className="min-w-0">
            <div className="truncate font-[family-name:var(--font-mono)] text-[12px] font-medium text-foreground">
              {fileDiff.prevName ? `${fileDiff.prevName} -> ${fileDiff.name}` : fileDiff.name}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground">
          {diffSummary.deletions > 0 && (
            <span className="file-toolbar-deletions">-{diffSummary.deletions}</span>
          )}
          {diffSummary.additions > 0 && (
            <span className="file-toolbar-additions">+{diffSummary.additions}</span>
          )}
        </div>
      </div>
      <div className="overflow-hidden rounded-b-lg">
        {rewrite && segments ? (
          !viewed && (
            <RewriteFlow
              fileName={fileDiff.name}
              segments={segments}
              rewrite={rewrite}
              commentEntries={commentEntries}
              draftComments={draftComments}
              diffStyle={diffStyle}
              wrap={wrap}
              onAddComment={onAddComment}
              onDeleteComment={onDeleteComment}
              onSetDraftStatus={onSetDraftStatus}
            />
          )
        ) : (
          <DiffBody
            fileDiff={fileDiff}
            commentEntries={commentEntries}
            draftComments={draftComments}
            diffStyle={diffStyle}
            wrap={wrap}
            viewed={viewed}
            onAddComment={onAddComment}
            onDeleteComment={onDeleteComment}
            onSetDraftStatus={onSetDraftStatus}
          />
        )}
      </div>
    </div>
  );
}

function SubPatchView({
  patch,
  commentEntries,
  draftComments,
  diffStyle,
  wrap,
  viewedFiles,
  readingMode,
  expandedRewrites,
  onAddComment,
  onDeleteComment,
  onSetDraftStatus,
  onToggleViewed,
  onReadingModeChange,
  onToggleRewrite,
  onSetRewritesExpanded,
}: {
  patch: SubPatch;
  commentEntries: CommentEntry[];
  draftComments: AgentDraftCommentDecision[];
  diffStyle: "unified" | "split";
  wrap: boolean;
  viewedFiles: Set<string>;
  readingMode: ReadingMode;
  expandedRewrites: Set<string>;
  onAddComment: (comment: Omit<ManualComment, "sub" | "source">) => void;
  onDeleteComment: (commentIndex: number) => void;
  onSetDraftStatus: (draftId: string, status: AgentDraftCommentDecision["status"]) => void;
  onToggleViewed: (file: string) => void;
  onReadingModeChange: (mode: ReadingMode) => void;
  onToggleRewrite: (blockId: string) => void;
  onSetRewritesExpanded: (blockIds: string[], expanded: boolean) => void;
}) {
  const fileDiffs = useMemo(() => {
    const parsed = parsePatchFiles(patch.diff);
    return parsed.flatMap((p) => p.files);
  }, [patch.diff]);

  const draftCounts = useMemo(() => countDraftStatuses(draftComments), [draftComments]);
  const hasRewrites = (patch.rewrites?.length ?? 0) > 0;
  const showRewrites = hasRewrites && readingMode === "rewrite";

  const rewriteContext = useMemo<RewriteContext | undefined>(
    () =>
      showRewrites
        ? { blocks: patch.rewrites!, revealed: expandedRewrites, onToggle: onToggleRewrite }
        : undefined,
    [showRewrites, patch.rewrites, expandedRewrites, onToggleRewrite],
  );

  // Files with at least one rewrite, cut into code and rewrite segments.
  const segmentsByFile = useMemo(
    () =>
      showRewrites
        ? new Map(
            segmentPatch(patch.diff, patch.rewrites!)
              .filter((file) => file.segments.some((segment) => segment.block))
              .map((file) => [file.file, file.segments]),
          )
        : undefined,
    [showRewrites, patch.diff, patch.rewrites],
  );

  const blockIds = patch.rewrites?.map((block) => block.id) ?? [];
  const allExpanded = blockIds.length > 0 && blockIds.every((id) => expandedRewrites.has(id));
  const coverage = useMemo(
    () => rewriteCoverage(patch.diff, patch.rewrites),
    [patch.diff, patch.rewrites],
  );
  // Change lines left to read as code: uncovered ones plus those under lifted rewrites.
  const toRead = showRewrites
    ? coverage.total -
      coverage.covered +
      (patch.rewrites ?? [])
        .filter((block) => expandedRewrites.has(block.id))
        .reduce((n, block) => n + block.changes.length, 0)
    : coverage.total;

  return (
    <div className="animate-fade-in-up">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-baseline gap-3">
            <span className="font-[family-name:var(--font-mono)] text-[11px] font-medium tracking-widest text-primary">
              {String(patch.index + 1).padStart(2, "0")}
            </span>
            <h3 className="font-[family-name:var(--font-mono)] text-base font-semibold tracking-tight">
              {patch.description}
            </h3>
          </div>
          {draftCounts.total > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Badge variant="outline" size="sm">
                <Bot className="mr-1 size-3" />
                {draftCounts.accepted} 已接受
              </Badge>
              <Badge variant="outline" size="sm">
                {draftCounts.pending} 待定
              </Badge>
              <Badge variant="outline" size="sm">
                {draftCounts.rejected} 已拒绝
              </Badge>
              {draftCounts.pending > 0 && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1.5"
                    onClick={() => {
                      draftComments
                        .filter((draft) => draft.status === "pending")
                        .forEach((draft) => onSetDraftStatus(draft.id, "accepted"));
                    }}
                  >
                    <UserCheck className="size-3" />
                    接受待定
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="gap-1.5"
                    onClick={() => {
                      draftComments
                        .filter((draft) => draft.status === "pending")
                        .forEach((draft) => onSetDraftStatus(draft.id, "rejected"));
                    }}
                  >
                    <Ban className="size-3" />
                    拒绝待定
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {hasRewrites && (
            <div className="inline-flex rounded-md border border-border bg-background/70 p-1 shadow-[0_1px_2px_oklch(0/0/0/0.05)]">
              {(
                [
                  ["rewrite", BookOpenText, "Rewrite"],
                  ["code", Rows3, "Code"],
                ] as const
              ).map(([mode, Icon, label]) => (
                <button
                  key={mode}
                  onClick={() => onReadingModeChange(mode)}
                  className={cn(
                    "flex items-center gap-1.5 rounded px-2.5 py-1 font-[family-name:var(--font-mono)] text-[10px] uppercase tracking-wider transition-colors",
                    readingMode === mode
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-surface hover:text-foreground",
                  )}
                >
                  <Icon className="size-3" />
                  {label}
                </button>
              ))}
            </div>
          )}
          {showRewrites && (
            <button
              onClick={() => onSetRewritesExpanded(blockIds, !allExpanded)}
              className="flex items-center gap-1.5 font-[family-name:var(--font-mono)] text-[10px] uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
              title={allExpanded ? "全部收起改写，恢复显示原代码" : "展开显示全部改写的原代码"}
            >
              <Code2 className="size-3" />
              {allExpanded ? "全部收起" : "全部展开"}
            </button>
          )}
          {hasRewrites && (
            <span
              className="font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground"
              title={`改写覆盖 ${coverage.total} 行变更代码中的 ${coverage.covered} 行`}
            >
              <span className="text-foreground">{toRead}</span>/{coverage.total} 行待读
            </span>
          )}
          <span className="flex items-center gap-1.5 font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground">
            <Eye className="size-3" />
            {fileDiffs.filter((fd) => viewedFiles.has(fd.name)).length}/{fileDiffs.length}
          </span>
        </div>
      </div>

      <div className="stagger-children space-y-3">
        {fileDiffs.map((fd) => (
          <FileDiffView
            key={fd.name}
            fileDiff={fd}
            rewrite={rewriteContext}
            segments={segmentsByFile?.get(fd.name)}
            commentEntries={commentEntries}
            draftComments={draftComments}
            diffStyle={diffStyle}
            wrap={wrap}
            viewed={viewedFiles.has(fd.name)}
            onAddComment={onAddComment}
            onDeleteComment={onDeleteComment}
            onSetDraftStatus={onSetDraftStatus}
            onToggleViewed={() => onToggleViewed(fd.name)}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function ReviewHelper({ patches, onSubmit }: ReviewHelperProps) {
  const [comments, setComments] = useState<ManualComment[]>([]);
  const [draftComments, setDraftComments] = useState<AgentDraftCommentDecision[]>([]);
  const [activeSub, setActiveSub] = useState(0);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(() => {
    if (typeof window === "undefined") return "split";
    const stored = window.localStorage.getItem(DIFF_STYLE_STORAGE_KEY);
    return stored === "unified" || stored === "split" ? stored : "split";
  });
  const [wrap, setWrap] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(DIFF_WRAP_STORAGE_KEY) === "1";
  });
  const [readingMode, setReadingMode] = useState<ReadingMode>(() => {
    if (typeof window === "undefined") return "rewrite";
    return window.localStorage.getItem(READING_MODE_STORAGE_KEY) === "code" ? "code" : "rewrite";
  });
  const [expandedRewrites, setExpandedRewrites] = useState<Set<string>>(new Set());
  // Every block the reviewer ever opened: where the rewrite was not enough.
  const [rewriteExpansions, setRewriteExpansions] = useState<Set<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [submittedCount, setSubmittedCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof window === "undefined") return SIDEBAR_DEFAULT;
    const stored = Number(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    return stored >= SIDEBAR_MIN && stored <= SIDEBAR_MAX ? stored : SIDEBAR_DEFAULT;
  });
  const [viewedFiles, setViewedFiles] = useState<Map<number, Set<string>>>(new Map());
  const prevAllViewedRef = useRef(false);
  const sidebarResizeRef = useRef<{ dragging: boolean; startX: number; startWidth: number }>({
    dragging: false,
    startX: 0,
    startWidth: 0,
  });

  // Initialize draft comments from patches
  useEffect(() => {
    setDraftComments(
      patches.flatMap((patch) =>
        patch.draftComments.map((draft) => ({
          ...draft,
          status: "pending" as const,
        })),
      ),
    );
  }, [patches]);

  useEffect(() => {
    window.localStorage.setItem(DIFF_STYLE_STORAGE_KEY, diffStyle);
  }, [diffStyle]);

  useEffect(() => {
    window.localStorage.setItem(DIFF_WRAP_STORAGE_KEY, wrap ? "1" : "0");
  }, [wrap]);

  useEffect(() => {
    window.localStorage.setItem(READING_MODE_STORAGE_KEY, readingMode);
  }, [readingMode]);

  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
  }, [sidebarWidth]);

  const setRewritesExpanded = useCallback((blockIds: string[], expanded: boolean) => {
    setExpandedRewrites((prev) => {
      const next = new Set(prev);
      for (const id of blockIds) {
        if (expanded) next.add(id);
        else next.delete(id);
      }
      return next;
    });
    if (expanded) {
      setRewriteExpansions((prev) => new Set([...prev, ...blockIds]));
    }
  }, []);

  const toggleRewrite = useCallback(
    (blockId: string) => setRewritesExpanded([blockId], !expandedRewrites.has(blockId)),
    [expandedRewrites, setRewritesExpanded],
  );

  const addComment = useCallback(
    (subIndex: number, comment: Omit<ManualComment, "sub" | "source">) => {
      setComments((prev) => [...prev, { ...comment, sub: subIndex, source: "human" }]);
    },
    [],
  );

  const deleteComment = useCallback((globalIndex: number) => {
    setComments((prev) => prev.filter((_, i) => i !== globalIndex));
  }, []);

  const setDraftStatus = useCallback(
    (draftId: string, status: AgentDraftCommentDecision["status"]) => {
      setDraftComments((prev) =>
        prev.map((draft) => (draft.id === draftId ? { ...draft, status } : draft)),
      );
    },
    [],
  );

  const onSidebarDragStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      sidebarResizeRef.current = { dragging: true, startX: e.clientX, startWidth: sidebarWidth };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [sidebarWidth],
  );

  const onSidebarDragMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const s = sidebarResizeRef.current;
    if (!s.dragging) return;
    const next = Math.min(
      SIDEBAR_MAX,
      Math.max(SIDEBAR_MIN, s.startWidth + (e.clientX - s.startX)),
    );
    setSidebarWidth(next);
  }, []);

  const onSidebarDragEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    sidebarResizeRef.current.dragging = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  }, []);

  const coverageBySub = useMemo(
    () =>
      new Map(patches.map((patch) => [patch.index, rewriteCoverage(patch.diff, patch.rewrites)])),
    [patches],
  );

  const submission = useMemo(
    () => buildSubmission(comments, draftComments, rewriteExpansions),
    [comments, draftComments, rewriteExpansions],
  );

  const handleSubmit = useCallback(async () => {
    if (submitting || submitted) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      if (onSubmit) await onSubmit(submission);
      setSubmittedCount(submission.comments.length);
      setSubmitted(true);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }, [submission, onSubmit, submitting, submitted]);

  const toggleViewed = useCallback((subIndex: number, fileName: string) => {
    setViewedFiles((prev) => {
      const next = new Map(prev);
      const files = new Set(next.get(subIndex) ?? []);
      if (files.has(fileName)) {
        files.delete(fileName);
      } else {
        files.add(fileName);
      }
      next.set(subIndex, files);
      return next;
    });
  }, []);

  const activeFileDiffs = useMemo(() => {
    if (!patches[activeSub]) return [];
    const parsed = parsePatchFiles(patches[activeSub].diff);
    return parsed.flatMap((p) => p.files);
  }, [patches, activeSub]);

  const activeViewedSet = viewedFiles.get(activeSub) ?? new Set();
  const allViewed =
    activeFileDiffs.length > 0 && activeFileDiffs.every((fd) => activeViewedSet.has(fd.name));

  useEffect(() => {
    prevAllViewedRef.current = allViewed;
  }, [activeSub]);

  useEffect(() => {
    if (allViewed && !prevAllViewedRef.current && activeSub < patches.length - 1) {
      const timer = setTimeout(() => setActiveSub((s) => s + 1), 600);
      prevAllViewedRef.current = allViewed;
      return () => clearTimeout(timer);
    }
    prevAllViewedRef.current = allViewed;
  }, [viewedFiles, allViewed, activeSub, patches.length]);

  const isStepViewed = useCallback(
    (subIndex: number) => {
      const viewed = viewedFiles.get(subIndex);
      if (!viewed || viewed.size === 0 || !patches[subIndex]) return false;
      const parsed = parsePatchFiles(patches[subIndex].diff);
      const files = parsed.flatMap((p) => p.files);
      return files.length > 0 && files.every((fd) => viewed.has(fd.name));
    },
    [viewedFiles, patches],
  );

  const activeComments = useMemo<CommentEntry[]>(() => {
    const result: CommentEntry[] = [];
    comments.forEach((comment, i) => {
      if (comment.sub === activeSub) result.push({ comment, globalIndex: i });
    });
    return result;
  }, [comments, activeSub]);

  const activeDraftComments = useMemo(
    () => draftComments.filter((draft) => draft.sub === activeSub),
    [draftComments, activeSub],
  );

  const activeCommentsRaw = activeComments.map((entry) => entry.comment);

  const handleDeleteComment = useCallback(
    (localIndex: number) => {
      const entry = activeComments[localIndex];
      if (entry) deleteComment(entry.globalIndex);
    },
    [activeComments, deleteComment],
  );

  const globalCommentCounts = useMemo(
    () => countCommentFlow(comments, draftComments),
    [comments, draftComments],
  );

  // -------------------------------------------------------------------------
  // Comment navigation: flat, ordered index of all anchors across patches
  // -------------------------------------------------------------------------
  const patchFileOrder = useMemo(() => {
    return patches.map((patch) => {
      const parsed = parsePatchFiles(patch.diff);
      return parsed.flatMap((p) => p.files).map((f) => f.name);
    });
  }, [patches]);

  const navEntries = useMemo<NavEntry[]>(() => {
    const list: NavEntry[] = [];
    comments.forEach((comment, i) => {
      list.push({
        id: `manual-${i}`,
        sub: comment.sub,
        file: comment.file,
        line: comment.line,
        side: comment.side,
        kind: "human",
        body: comment.body,
      });
    });
    draftComments.forEach((draft) => {
      list.push({
        id: `draft-${draft.id}`,
        sub: draft.sub,
        file: draft.file,
        line: draft.line,
        side: draft.side,
        kind: "draft",
        status: draft.status,
        body: draft.body,
      });
    });
    list.sort((a, b) => {
      if (a.sub !== b.sub) return a.sub - b.sub;
      const order = patchFileOrder[a.sub] ?? [];
      const ai = order.indexOf(a.file);
      const bi = order.indexOf(b.file);
      if (ai !== bi) return ai - bi;
      if (a.line !== b.line) return a.line - b.line;
      if (a.side !== b.side) return a.side === "deletions" ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    return list;
  }, [comments, draftComments, patchFileOrder]);

  const [navCursor, setNavCursor] = useState<string | null>(null);
  const [pendingScroll, setPendingScroll] = useState<NavEntry | null>(null);

  // Keep cursor pointing at something valid as entries change.
  useEffect(() => {
    if (navEntries.length === 0) {
      if (navCursor !== null) setNavCursor(null);
      return;
    }
    if (!navCursor || !navEntries.some((e) => e.id === navCursor)) {
      setNavCursor(navEntries[0].id);
    }
  }, [navEntries, navCursor]);

  const gotoEntry = useCallback(
    (entry: NavEntry) => {
      setNavCursor(entry.id);
      setPendingScroll(entry);
      if (activeSub !== entry.sub) setActiveSub(entry.sub);
    },
    [activeSub],
  );

  const gotoStep = useCallback(
    (step: 1 | -1) => {
      if (navEntries.length === 0) return;
      const idx = navEntries.findIndex((e) => e.id === navCursor);
      const next = idx < 0 ? 0 : (idx + step + navEntries.length) % navEntries.length;
      gotoEntry(navEntries[next]);
    },
    [navEntries, navCursor, gotoEntry],
  );

  // Resolve a pending scroll once activeSub matches and the target DOM exists.
  // Unfold a viewed file first if needed.
  useEffect(() => {
    if (!pendingScroll) return;
    if (activeSub !== pendingScroll.sub) return;

    const viewed = viewedFiles.get(pendingScroll.sub);
    if (viewed?.has(pendingScroll.file)) {
      toggleViewed(pendingScroll.sub, pendingScroll.file);
      return;
    }

    let cancelled = false;
    let attempts = 0;
    const tryScroll = () => {
      if (cancelled) return;
      const el = document.querySelector(
        `[data-annotation-id="${pendingScroll.id}"]`,
      ) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.remove("annotation-anchor-flash");
        // Re-flow so the animation restarts on repeat jumps.
        void el.offsetWidth;
        el.classList.add("annotation-anchor-flash");
        window.setTimeout(() => el.classList.remove("annotation-anchor-flash"), 1700);
        setPendingScroll(null);
      } else if (attempts < 60) {
        attempts++;
        requestAnimationFrame(tryScroll);
      } else {
        setPendingScroll(null);
      }
    };
    const handle = requestAnimationFrame(tryScroll);
    return () => {
      cancelled = true;
      cancelAnimationFrame(handle);
    };
  }, [pendingScroll, activeSub, viewedFiles, toggleViewed]);

  // j/k or n/p keyboard shortcuts; skip when typing.
  const navCursorIndex = navCursor ? navEntries.findIndex((e) => e.id === navCursor) : -1;

  const activeCommentCounts = useMemo(
    () => countCommentFlow(activeCommentsRaw, activeDraftComments),
    [activeCommentsRaw, activeDraftComments],
  );

  if (submitted) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-background text-foreground">
        <div className="animate-fade-in-up flex size-14 items-center justify-center rounded-full bg-success/15 shadow-[0_0_20px_oklch(0.65_0.17_155/0.15)]">
          <Check className="size-6 text-success" strokeWidth={2.5} />
        </div>
        <div className="animate-fade-in-up text-center" style={{ animationDelay: "80ms" }}>
          <p className="font-[family-name:var(--font-mono)] text-lg font-semibold tracking-tight">
            评审已提交
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            已发送 {submittedCount} 条最终评论，可以关闭此页签。
          </p>
        </div>
      </div>
    );
  }

  if (patches.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-background text-foreground">
        <div className="animate-pulse-dot size-2 rounded-full bg-primary" />
        <span className="font-[family-name:var(--font-mono)] text-xs tracking-widest text-muted-foreground">
          加载中…
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-full bg-background text-foreground">
      <nav
        className="relative flex shrink-0 flex-col border-r border-border bg-card"
        style={{ width: sidebarWidth }}
      >
        <div
          aria-hidden="true"
          role="separator"
          aria-orientation="vertical"
          title="拖动调整宽度"
          className="absolute inset-y-0 -right-px z-30 w-1.5 cursor-col-resize select-none bg-transparent transition-colors hover:bg-primary/40 active:bg-primary/60"
          onPointerDown={onSidebarDragStart}
          onPointerMove={onSidebarDragMove}
          onPointerUp={onSidebarDragEnd}
          onPointerCancel={onSidebarDragEnd}
        />
        <div className="flex items-center justify-between px-4 pb-3 pt-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Logo className="size-7" />
            <h1 className="whitespace-nowrap font-[family-name:var(--font-mono)] text-[11px] font-medium tracking-[0.2em] text-muted-foreground">
              评审
              <span className="ml-2 tracking-[0.05em] text-muted-foreground/50">
                {patches.filter((p) => !p.referenceFiles).length} 个 patch
              </span>
            </h1>
          </div>
          <SettingsPopover
            wrap={wrap}
            onWrapChange={setWrap}
            diffStyle={diffStyle}
            onDiffStyleChange={setDiffStyle}
          />
        </div>

        {globalCommentCounts.totalDrafts > 0 && (
          <div className="px-3 pb-3">
            <div className="rounded-md border border-border/70 bg-background/60 p-3">
              <CommentStatusCard title="整体评审" counts={globalCommentCounts} minimal />
            </div>
          </div>
        )}

        {navEntries.length > 0 && (
          <CommentNavigatorRail
            entries={navEntries}
            cursorIndex={navCursorIndex}
            onPrev={() => gotoStep(-1)}
            onNext={() => gotoStep(1)}
          />
        )}

        <div className="rail-track stagger-children flex-1 overflow-y-auto px-2 py-2">
          {patches.map((patch) => {
            const subComments = comments.filter((comment) => comment.sub === patch.index);
            const subDraftComments = draftComments.filter((draft) => draft.sub === patch.index);
            const commentCounts = countCommentFlow(subComments, subDraftComments);
            const isActive = activeSub === patch.index;
            const stepDone = isStepViewed(patch.index);

            return (
              <button
                key={patch.index}
                onClick={() => setActiveSub(patch.index)}
                title={patch.description}
                className={cn(
                  "animate-fade-in-up group relative flex w-full items-start gap-3 rounded-md px-2 py-2.5 text-left transition-all duration-150",
                  isActive ? "bg-surface" : "hover:bg-surface/50",
                )}
              >
                <div className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center">
                  {stepDone ? (
                    <span className="flex size-5 items-center justify-center rounded-full bg-success/20 text-success">
                      <Check className="size-3" strokeWidth={2.5} />
                    </span>
                  ) : (
                    <span
                      className={cn(
                        "flex size-5 items-center justify-center rounded-full font-[family-name:var(--font-mono)] text-[10px] font-semibold transition-all duration-150",
                        isActive
                          ? "bg-primary text-primary-foreground shadow-[0_0_8px_oklch(0.922_0_0/0.25)]"
                          : "border border-border bg-card text-muted-foreground group-hover:border-foreground/20 group-hover:text-foreground/70",
                      )}
                    >
                      {patch.index + 1}
                    </span>
                  )}
                </div>

                <div className="min-w-0 flex-1 pt-px">
                  <span
                    className={cn(
                      "block break-words text-[13px] leading-snug transition-colors",
                      stepDone
                        ? "text-muted-foreground line-through decoration-muted-foreground/30"
                        : isActive
                          ? "font-medium text-foreground"
                          : "text-muted-foreground group-hover:text-foreground/80",
                    )}
                  >
                    {patch.description}
                  </span>
                  {patch.referenceFiles && (
                    <span className="mt-1 inline-flex items-center gap-1 rounded border border-border bg-background/70 px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground">
                      仅展示 · 不评审
                    </span>
                  )}
                  {(patch.rewrites?.length ?? 0) > 0 && (
                    <span
                      className="mt-1 mr-2 inline-flex items-center gap-1 font-[family-name:var(--font-mono)] text-[10px] text-primary/70"
                      title={`${patch.rewrites!.length} 个改写块覆盖 ${coverageBySub.get(patch.index)!.total} 行变更中的 ${coverageBySub.get(patch.index)!.covered} 行`}
                    >
                      <BookOpenText className="size-2.5" />
                      {coverageBySub.get(patch.index)!.covered}/
                      {coverageBySub.get(patch.index)!.total} 行已改写
                    </span>
                  )}
                  {(subComments.length > 0 || subDraftComments.length > 0) && (
                    <span className="mt-1 inline-flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground/60">
                      {commentCounts.final > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <MessageSquare className="size-2.5" />
                          {commentCounts.final}
                        </span>
                      )}
                      {commentCounts.human > 0 && <span>{commentCounts.human} 条人工</span>}
                      {commentCounts.included > 0 && <span>已接受 {commentCounts.included}</span>}
                      {commentCounts.pending > 0 && <span>待定 {commentCounts.pending}</span>}
                      {commentCounts.omitted > 0 && <span>已拒绝 {commentCounts.omitted}</span>}
                    </span>
                  )}
                  {isActive && activeCommentCounts.totalDrafts > 0 && (
                    <div className="mt-3 rounded-md border border-border/60 bg-background/55 p-2.5">
                      <CommentStatusCard title="当前 patch" counts={activeCommentCounts} compact />
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <div className="border-t border-border p-3">
          <Button
            variant="default"
            className="w-full gap-2"
            onClick={handleSubmit}
            disabled={submitting}
          >
            <ArrowUp className="size-3.5" />
            <span className="font-[family-name:var(--font-mono)] text-xs tracking-wide">
              {submitError ? "重试" : "提交"}
            </span>
            <Badge variant="default" size="sm">
              {submission.comments.length}
            </Badge>
          </Button>
          {submitting && (
            <p className="mt-2 font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground">
              提交中…
            </p>
          )}
          {submitError && (
            <div className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5">
              <p className="text-[11px] font-semibold text-destructive">评审提交失败</p>
              <p className="mt-1 text-[11px] leading-relaxed text-foreground/80">
                评审服务可能已停止（例如被超时终止）。你的评论仍保留在本页面。
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-foreground/80">
                请回到 CodeFree 会话，让 agent 重启评审服务后再点"重试"。
              </p>
              <p className="mt-1 font-[family-name:var(--font-mono)] text-[10px] text-destructive/70">
                {submitError}
              </p>
            </div>
          )}
        </div>
      </nav>

      <main className="flex-1 overflow-y-auto">
        <div className="p-6">
          {patches[activeSub]?.referenceFiles ? (
            <ReferenceFilesView patch={patches[activeSub]} />
          ) : (
            patches[activeSub] && (
              <SubPatchView
                key={activeSub}
                patch={patches[activeSub]}
                commentEntries={activeComments}
                draftComments={activeDraftComments}
                diffStyle={diffStyle}
                wrap={wrap}
                viewedFiles={activeViewedSet}
                onAddComment={(comment) => addComment(activeSub, comment)}
                onDeleteComment={handleDeleteComment}
                onSetDraftStatus={setDraftStatus}
                onToggleViewed={(file) => toggleViewed(activeSub, file)}
                readingMode={readingMode}
                expandedRewrites={expandedRewrites}
                onReadingModeChange={setReadingMode}
                onToggleRewrite={toggleRewrite}
                onSetRewritesExpanded={setRewritesExpanded}
              />
            )
          )}
        </div>
      </main>
    </div>
  );
}

/**
 * Read-only placeholder group (T24): generic/large files (lock, editor config)
 * that are intentionally not in review.diff. Shown for completeness so the
 * reviewer still sees every submitted file, but with no diff and no review
 * affordances.
 */
function ReferenceFilesView({ patch }: { patch: SubPatch }) {
  const totalAdd = patch.referenceFiles?.reduce((n, f) => n + f.add, 0) ?? 0;
  const totalDel = patch.referenceFiles?.reduce((n, f) => n + f.del, 0) ?? 0;
  const intro =
    patch.referenceKind === "sdd"
      ? "以下为 SDD 数字员工生成的过程文档（状态机、索引、需求/接口/任务与 Gate 报告等），不参与 AI 分析与评审，仅在此列出展示。"
      : "以下为通用/体积较大的文件（如 lock 文件、编辑器配置），不参与 AI 分析与评审，仅在此列出展示。";
  return (
    <div className="flex h-full flex-col">
      <header className="mb-4 flex items-center gap-2">
        <div className="flex size-5 items-center justify-center rounded-full border border-border bg-card font-[family-name:var(--font-mono)] text-[10px] font-semibold text-muted-foreground">
          {patch.index + 1}
        </div>
        <span className="font-[family-name:var(--font-mono)] text-xs tracking-wide text-muted-foreground">
          {patch.description}
        </span>
        <span className="rounded border border-border bg-background/70 px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground">
          仅展示 · 不评审
        </span>
      </header>

      <p className="mb-4 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
        {intro}
        {totalAdd > 0 || totalDel > 0 ? ` 共 ${totalAdd} 行新增、${totalDel} 行删除。` : ""}
        如需查看具体改动，请到 MR 页面查看。
      </p>

      <div className="overflow-hidden rounded-md border border-border">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="border-b border-border bg-background/60 font-[family-name:var(--font-mono)] text-[11px] tracking-wide text-muted-foreground">
              <th className="px-3 py-2 font-medium">文件</th>
              <th className="w-24 px-3 py-2 text-right font-medium">新增</th>
              <th className="w-24 px-3 py-2 text-right font-medium">删除</th>
            </tr>
          </thead>
          <tbody>
            {patch.referenceFiles!.map((f) => (
              <tr key={f.file} className="border-b border-border/60 last:border-0">
                <td className="px-3 py-2 font-[family-name:var(--font-mono)] text-[12px] text-foreground/90">
                  {f.file}
                </td>
                <td className="px-3 py-2 text-right text-success">{f.add}</td>
                <td className="px-3 py-2 text-right text-destructive">{f.del}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * View settings behind a gear button in the sidebar header: line wrap and
 * diff style. Hand-rolled popover: click-outside and Escape close it.
 */
function SettingsPopover({
  wrap,
  onWrapChange,
  diffStyle,
  onDiffStyleChange,
}: {
  wrap: boolean;
  onWrapChange: (wrap: boolean) => void;
  diffStyle: "unified" | "split";
  onDiffStyleChange: (style: "unified" | "split") => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          title="视图设置"
          aria-label="视图设置"
          className={cn(
            "flex size-7 items-center justify-center rounded-md border border-border transition-colors",
            "bg-background/70 text-muted-foreground hover:bg-surface hover:text-foreground",
            "data-[state=open]:bg-primary data-[state=open]:text-primary-foreground",
          )}
        >
          <Settings2 className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-64 p-3">
        <div className="font-[family-name:var(--font-mono)] text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
          视图设置
        </div>
        <button
          type="button"
          role="checkbox"
          aria-checked={wrap}
          onClick={() => onWrapChange(!wrap)}
          className="mt-3.5 flex w-full cursor-pointer select-none items-center justify-between rounded text-left text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          长行自动换行
          <span
            className={cn(
              "flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
              wrap
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card hover:border-foreground/30",
            )}
          >
            {wrap && <Check className="size-3" strokeWidth={3.5} />}
          </span>
        </button>
        <div className="mt-3.5 flex items-center justify-between gap-3 text-xs">
          <span>对比视图</span>
          <div className="inline-flex rounded-md border border-border bg-background/70 p-1">
            <button
              onClick={() => onDiffStyleChange("split")}
              className={cn(
                "flex items-center gap-1.5 rounded px-3 py-1 text-[11px] transition-colors",
                diffStyle === "split"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-surface hover:text-foreground",
              )}
              title="左右分栏对比"
            >
              <Columns2 className="size-3" />
              分栏
            </button>
            <button
              onClick={() => onDiffStyleChange("unified")}
              className={cn(
                "flex items-center gap-1.5 rounded px-3 py-1 text-[11px] transition-colors",
                diffStyle === "unified"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-surface hover:text-foreground",
              )}
              title="上下合并对比"
            >
              <Rows3 className="size-3" />
              合并
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Comment navigator (floating panel + prev/next)
// ---------------------------------------------------------------------------

type NavEntry = {
  id: string;
  sub: number;
  file: string;
  line: number;
  side: "additions" | "deletions";
  kind: "human" | "draft";
  status?: AgentDraftCommentDecision["status"];
  body: string;
};

function CommentNavigatorRail({
  entries,
  cursorIndex,
  onPrev,
  onNext,
}: {
  entries: NavEntry[];
  cursorIndex: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="flex items-center justify-between border-y border-border/60 bg-background/40 px-3 py-2">
      <span className="flex items-center gap-1.5 font-[family-name:var(--font-mono)] text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
        <ListTree className="size-3" />
        评论
      </span>
      <div className="flex items-center gap-1.5">
        <span className="font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground">
          {Math.max(cursorIndex, 0) + 1} / {entries.length}
        </span>
        <div className="flex items-center gap-0.5 rounded-md border border-primary/40 bg-primary px-0.5 py-0.5 text-primary-foreground">
          <button
            onClick={onPrev}
            className="rounded p-0.5 transition-colors hover:bg-primary-foreground/15"
            title="上一条评论"
          >
            <ChevronUp className="size-3.5" />
          </button>
          <button
            onClick={onNext}
            className="rounded p-0.5 transition-colors hover:bg-primary-foreground/15"
            title="下一条评论"
          >
            <ChevronDown className="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
