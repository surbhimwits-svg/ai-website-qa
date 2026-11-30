import { after, NextResponse } from "next/server";
import { requestSiteCancel, siteStatus } from "@/lib/site/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let r: Awaited<ReturnType<typeof requestSiteCancel>>;
  try {
    r = await requestSiteCancel(id);
  } catch {
    return NextResponse.json({ error: "The website test could not be cancelled. Please try again." }, { status: 503 });
  }
  if (!r) return NextResponse.json({ error: "Website test not found or expired." }, { status: 404 });
  if (r.work) after(r.work);
  return NextResponse.json({ status: siteStatus(r.job) }, { status: 202 });
}
