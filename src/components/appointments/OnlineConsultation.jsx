import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Building2, Video, Copy, Send, RefreshCw, AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import client from "@/api/client";
import { showApiError } from "@/lib/apiRequest";

// Online consultations: the visit happens on a Google Meet that the backend puts
// on the doctor's own Google Calendar (backend/src/lib/googleMeet.js). Only
// doctors who have connected Google Calendar can take one.

/** Ids of doctors whose Google Calendar is connected, and whether Google is set up at all. */
export function useMeetDoctors(enabled = true) {
  const [state, setState] = useState({ loading: true, configured: false, doctorIds: [] });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    client.get("/google-calendar/doctors")
      .then((res) => alive && setState({ loading: false, configured: !!res.data?.configured, doctorIds: res.data?.doctorIds || [] }))
      .catch(() => alive && setState({ loading: false, configured: false, doctorIds: [] }));
    return () => { alive = false; };
  }, [enabled]);
  return state;
}

const MODES = [
  { value: "in_person", label: "In-person", hint: "Patient visits the hospital or clinic", icon: Building2 },
  { value: "online", label: "Online Consultation", hint: "Consult the patient over video", icon: Video },
];

/**
 * The "Consultation Mode" cards plus, for Online, the patient's e-mail. Used by
 * both the new and the edit appointment form (fields: consultationMode, patientEmail).
 */
export function ConsultationModeField({ form, doctorId, patientEmailDefault, meetDoctors }) {
  const mode = form.watch("consultationMode");
  const doctorReady = !!doctorId && meetDoctors.doctorIds.includes(doctorId);
  const onlineBlocked = !meetDoctors.loading && (!meetDoctors.configured || (doctorId && !doctorReady));

  // A doctor change can leave "Online" picked for a doctor who can't take it.
  useEffect(() => {
    if (mode === "online" && doctorId && !meetDoctors.loading && !doctorReady) {
      form.setValue("consultationMode", "in_person");
    }
  }, [mode, doctorId, doctorReady, meetDoctors.loading, form]);

  return (
    <div className="space-y-3">
      <FormField
        control={form.control}
        name="consultationMode"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Consultation Mode</FormLabel>
            <div className="grid grid-cols-2 gap-3" role="radiogroup">
              {MODES.map(({ value, label, hint, icon: Icon }) => {
                const selected = field.value === value;
                const disabled = value === "online" && onlineBlocked;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    onClick={() => {
                      field.onChange(value);
                      if (value === "online" && !form.getValues("patientEmail") && patientEmailDefault) {
                        form.setValue("patientEmail", patientEmailDefault);
                      }
                    }}
                    className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
                      selected ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-gray-200 hover:bg-gray-50"
                    } ${disabled ? "cursor-not-allowed opacity-50 hover:bg-transparent" : ""}`}
                  >
                    <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${selected ? "text-primary" : "text-gray-500"}`} />
                    <span>
                      <span className="block text-sm font-medium">{label}</span>
                      <span className="block text-xs text-gray-500">{hint}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {onlineBlocked && (
              <p className="text-xs text-gray-500">
                {!meetDoctors.configured
                  ? "Online consultation isn't available — Google sign-in is not set up on the server."
                  : "Online consultation isn't available with this doctor — they haven't connected Google Calendar from their profile."}
              </p>
            )}
            <FormMessage />
          </FormItem>
        )}
      />

      {mode === "online" && (
        <FormField
          control={form.control}
          name="patientEmail"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Patient e-mail</FormLabel>
              <FormControl>
                <Input type="email" placeholder="patient@example.com" {...field} value={field.value || ""} />
              </FormControl>
              <p className="text-xs text-gray-500">
                A Google Meet link will be created on the doctor's calendar and sent to the patient and the doctor on WhatsApp and e-mail. Without an e-mail, the patient gets it on WhatsApp only.
              </p>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
    </div>
  );
}

/** Small "Online" pill; red when the Meet link could not be made. */
export function OnlineBadge({ appointment, className = "" }) {
  if (appointment?.consultationMode !== "online") return null;
  const failed = appointment.meetSyncStatus === "failed";
  return (
    <Badge
      variant="outline"
      title={failed ? appointment.meetSyncError : "Online consultation (Google Meet)"}
      className={`${failed ? "border-red-200 bg-red-50 text-red-700" : "border-blue-200 bg-blue-50 text-blue-700"} ${className}`}
    >
      {failed ? <AlertTriangle className="mr-1 h-3 w-3" /> : <Video className="mr-1 h-3 w-3" />}
      {failed ? "Meet link failed" : "Online"}
    </Badge>
  );
}

/** In-person or Online — for the Mode column. */
export function ModeBadge({ appointment, className = "" }) {
  if (appointment?.consultationMode === "online") return <OnlineBadge appointment={appointment} className={className} />;
  return (
    <Badge variant="outline" className={`border-gray-200 bg-gray-50 text-gray-700 ${className}`}>
      <Building2 className="mr-1 h-3 w-3" />
      In-person
    </Badge>
  );
}

const LIVE =["scheduled", "confirmed", "checked_in", "in_progress"];

/** Join / Copy / Resend — or Retry when the link failed — for an online appointment. */
export function MeetActions({ appointment, onChanged, compact = false }) {
  const [busy, setBusy] = useState(null);
  if (appointment?.consultationMode !== "online" || !LIVE.includes(appointment.status)) return null;

  const size = compact ? "h-7 px-2 text-xs" : "";

  const retry = async () => {
    setBusy("retry");
    try {
      await client.post(`/appointments/${appointment.id}/meet/retry`);
      toast.success("Google Meet link created and sent");
      onChanged?.();
    } catch (err) {
      showApiError(err, "Couldn't create the Meet link");
      onChanged?.();
    } finally {
      setBusy(null);
    }
  };

  const resend = async () => {
    setBusy("resend");
    try {
      const res = await client.post(`/appointments/${appointment.id}/meet/resend`);
      // No WhatsApp API on the server: it hands back wa.me links for staff to send.
      const links = res.data?.waLinks || [];
      links.forEach((l) => window.open(l.url, "_blank", "noopener"));
      const mailed = (res.data?.email || []).filter((e) => e.ok).length;
      toast.success("Meet link sent", {
        description: [
          links.length ? `WhatsApp opened for ${links.map((l) => l.who).join(" and ")}` : null,
          mailed ? `e-mailed to ${mailed} recipient${mailed > 1 ? "s" : ""}` : null,
        ].filter(Boolean).join(" · ") || undefined,
      });
    } catch (err) {
      showApiError(err, "Couldn't send the Meet link");
    } finally {
      setBusy(null);
    }
  };

  if (!appointment.meetLink) {
    return (
      <Button type="button" size="sm" variant="outline" className={`${size} text-red-700`} onClick={retry} disabled={busy === "retry"}>
        {busy === "retry" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <RefreshCw className="mr-1 h-3 w-3" />}
        Retry Meet link
      </Button>
    );
  }

  return (
    <div className="flex flex-wrap gap-1">
      <Button type="button" size="sm" variant="outline" className={size} asChild>
        <a href={appointment.meetLink} target="_blank" rel="noopener noreferrer">
          <Video className="mr-1 h-3 w-3" />Join
        </a>
      </Button>
      <Button
        type="button" size="sm" variant="ghost" className={size} title="Copy Meet link"
        onClick={() => navigator.clipboard?.writeText(appointment.meetLink).then(() => toast.success("Meet link copied"), () => toast.error("Couldn't copy the link"))}
      >
        <Copy className="h-3 w-3" />
      </Button>
      <Button type="button" size="sm" variant="ghost" className={size} title="Send the link again" onClick={resend} disabled={busy === "resend"}>
        {busy === "resend" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
      </Button>
    </div>
  );
}

/** Whether "Start consultation" should be offered now: online, upcoming, from 10 minutes before the slot. */
export function canStartOnline(appointment, now = new Date()) {
  if (appointment?.consultationMode !== "online" || !appointment.meetLink) return false;
  if (!["scheduled", "confirmed", "checked_in"].includes(appointment.status)) return false;
  const day = new Date(appointment.appointmentDate);
  const [h, m] = String(appointment.appointmentTime || "0:0").split(":").map(Number);
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h || 0, m || 0);
  return now.getTime() >= start.getTime() - 10 * 60_000;
}
