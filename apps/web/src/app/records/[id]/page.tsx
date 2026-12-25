import { ActiveWorkspaceRedirect } from '@/components/active-workspace-redirect';

/** A bookmark from before records had a workspace in their address. */
export default async function RecordEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ActiveWorkspaceRedirect section={`records/${encodeURIComponent(id)}`} title="Record" />;
}
