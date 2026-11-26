import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CalendarCheck, CalendarX, Loader2 } from "lucide-react";
import { toast } from "sonner";
import client from "@/api/client";
import { showApiError } from "@/lib/apiRequest";

// A doctor's own Google Calendar, for online consultations. Shown only to a
// signed-in doctor: Connect sends them to Google's consent screen, and Google's
// redirect brings them back here with ?googleCalendar=ok|error.
export default function GoogleCalendarCard() {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();

  const load = useCallback(() => {
    client.get("/google-calendar/status").then((res) => setStatus(res.data)).catch(() => setStatus(null));
  }, []);
  useEffect(load, [load]);

  // Back from Google: say how it went once, then clean the URL.
  useEffect(() => {
    const result = searchParams.get("googleCalendar");
    if (!result) return;
    if (result === "ok") toast.success("Google Calendar connected", { description: searchParams.get("email") || undefined });
    else toast.error("Google Calendar was not connected", { description: searchParams.get("message") || undefined });
    ["googleCalendar", "status", "email", "message"].forEach((k) => searchParams.delete(k));
    setSearchParams(searchParams, { replace: true });
    load();
  }, [searchParams, setSearchParams, load]);

  if (status?.role !== "doctor" || !status.configured) return null;
  const conn = status.connection;
  const active = conn?.status === "active";

  const connect = async () => {
    setBusy(true);
    try {
      const res = await client.get("/google-calendar/connect-url");
      window.location.href = res.data.url;
    } catch (err) {
      showApiError(err, "Couldn't start Google sign-in");
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm("Disconnect Google Calendar? New online consultations can't be booked with you until you connect again.")) return;
    setBusy(true);
    try {
      await client.delete("/google-calendar");
      toast.success("Google Calendar disconnected");
      load();
    } catch (err) {
      showApiError(err, "Couldn't disconnect Google Calendar");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex items-center gap-3">
          {active ? <CalendarCheck className="h-5 w-5 text-green-600" /> : <CalendarX className="h-5 w-5 text-gray-400" />}
          <div>
            <div className="text-sm font-medium">
              {active ? `Google Calendar connected — ${conn.googleEmail}` : conn ? "Google Calendar connection expired" : "Google Calendar not connected"}
            </div>
            <div className="text-xs text-gray-500">
              {active
                ? "Online consultations booked with you get a Google Meet on this calendar."
                : "Connect your Google account so patients can book online (Google Meet) consultations with you."}
            </div>
          </div>
        </div>
        {active ? (
          <Button variant="outline" size="sm" onClick={disconnect} disabled={busy}>Disconnect</Button>
        ) : (
          <Button size="sm" onClick={connect} disabled={busy}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {conn ? "Reconnect Google Calendar" : "Connect Google Calendar"}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
