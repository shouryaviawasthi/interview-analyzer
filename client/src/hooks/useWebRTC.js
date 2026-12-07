import { useEffect, useRef, useState } from "react";
import { getSocket } from "../socket/socket";

const configuredIceServers = import.meta.env.VITE_ICE_SERVERS;
const rtcConfig = {
  iceServers: configuredIceServers
    ? JSON.parse(configuredIceServers)
    : [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun.cloudflare.com:3478" },
      ],
};

/**
 * useWebRTC — manages a single RTCPeerConnection for a 1-on-1 interview.
 *
 * Architecture:
 *  - Effect 1: Creates the RTCPeerConnection and wires socket signaling
 *    (offer/answer/ICE relay) as soon as the socket room is joined.
 *    Does NOT require localStream — a participant whose camera was denied
 *    can still receive the other person's video.
 *  - Effect 2: Adds local media tracks to the existing PC when localStream
 *    becomes available (decoupled from PC lifecycle).
 *  - Effect 3: The interviewer creates an offer when a candidate appears in
 *    roomState.participants. Uses React state (not socket events) to avoid
 *    timing issues with Strict Mode double-mounting.
 *  - Effect 4: Clears remoteStream when the other participant leaves.
 */
export const useWebRTC = ({ interviewId, user, localStream, connectionState, roomState }) => {
  const peerConnectionRef = useRef(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [webrtcStatus, setWebrtcStatus] = useState("new");
  const remoteStreamRef = useRef(null);
  const localStreamRef = useRef(localStream);
  localStreamRef.current = localStream;
  const pendingCandidates = useRef([]);
  const offeredCandidateSocketIdRef = useRef(null);
  const makingOfferRef = useRef(false);
  const ignoreOfferRef = useRef(false);
  const [pcVersion, setPcVersion] = useState(0);

  const attachLocalTracksToPc = async (pc, stream) => {
    if (!pc || !stream || pc.signalingState === "closed") return false;

    let needsRenegotiation = false;
    const transceivers = pc.getTransceivers();

    for (const track of stream.getTracks()) {
      // Prefer an already-negotiated transceiver (mid !== null) so we never
      // attach media to an unused mid=null transceiver on the answerer.
      const transceiver =
        transceivers.find(
          (item) => !item.stopped && item.mid !== null && item.receiver.track?.kind === track.kind
        ) ||
        transceivers.find(
          (item) => !item.stopped && item.receiver.track?.kind === track.kind
        );

      if (transceiver) {
        await transceiver.sender.replaceTrack(track);
        if (transceiver.direction !== "sendrecv") {
          transceiver.direction = "sendrecv";
        }
        if (pc.remoteDescription && transceiver.currentDirection !== "sendrecv") {
          needsRenegotiation = true;
        }
      } else if (!pc.getSenders().some((sender) => sender.track === track)) {
        pc.addTrack(track, stream);
        if (pc.remoteDescription) {
          needsRenegotiation = true;
        }
      }
      console.log("[WebRTC] Attached local track:", track.kind);
    }

    return needsRenegotiation;
  };

  // ─── Effect 1: Create PeerConnection + wire socket signaling ─────────
  useEffect(() => {
    if (!interviewId || !user || connectionState !== "joined") return;

    const socket = getSocket();
    if (!socket) return;

    // Create peer connection
    const pc = new RTCPeerConnection(rtcConfig);
    peerConnectionRef.current = pc;
    remoteStreamRef.current = new MediaStream();
    offeredCandidateSocketIdRef.current = null;
    makingOfferRef.current = false;
    ignoreOfferRef.current = false;
    pendingCandidates.current = [];
    const isPolite = user?.role === "candidate";

    console.log("[WebRTC] PeerConnection created");

    // Pre-create sendrecv transceivers on the offerer (interviewer) so both
    // audio and video m-lines are always present even before local media is ready.
    if (user?.role === "interviewer") {
      const outgoingStream = new MediaStream();
      for (const kind of ["audio", "video"]) {
        try {
          pc.addTransceiver(kind, {
            direction: "sendrecv",
            streams: [outgoingStream],
          });
        } catch (err) {
          console.warn(`[WebRTC] Could not prepare ${kind} transceiver:`, err.message);
        }
      }
    }

    // --- Connection state updates ---
    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      console.log("[WebRTC] ICE connection state:", state);
      setWebrtcStatus(state);
    };

    // --- Remote tracks ---
    pc.ontrack = (event) => {
      console.log("[WebRTC] Remote track received:", event.track.kind);
      const trackMap = new Map();
      for (const t of remoteStreamRef.current?.getTracks() || []) {
        trackMap.set(t.id, t);
      }
      for (const t of event.streams?.[0]?.getTracks() || []) {
        trackMap.set(t.id, t);
      }
      trackMap.set(event.track.id, event.track);

      const stream = new MediaStream(Array.from(trackMap.values()));
      remoteStreamRef.current = stream;
      setRemoteStream(stream);
    };

    // --- ICE candidates → relay via socket ---
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        socket.emit("webrtc-ice-candidate", {
          interviewId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    // --- Socket signaling handlers ---
    const handleOffer = async ({ offer }) => {
      try {
        console.log("[WebRTC] Received offer");
        const offerCollision =
          makingOfferRef.current || pc.signalingState !== "stable";

        ignoreOfferRef.current = !isPolite && offerCollision;
        if (ignoreOfferRef.current) {
          console.log("[WebRTC] Ignoring colliding offer (impolite peer)");
          return;
        }

        await pc.setRemoteDescription(new RTCSessionDescription(offer));

        // Ensure all negotiated transceivers are sendrecv and have local tracks attached
        // before creating the answer.
        for (const transceiver of pc.getTransceivers()) {
          if (!transceiver.stopped && transceiver.direction !== "sendrecv") {
            transceiver.direction = "sendrecv";
          }
        }
        if (localStreamRef.current) {
          await attachLocalTracksToPc(pc, localStreamRef.current);
        }

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit("webrtc-answer", { interviewId, answer: pc.localDescription });
        console.log("[WebRTC] Answer sent");

        // Flush queued ICE candidates
        for (const c of pendingCandidates.current) {
          await pc.addIceCandidate(c);
        }
        pendingCandidates.current = [];
      } catch (err) {
        console.error("[WebRTC] Error handling offer:", err);
      }
    };

    const handleAnswer = async ({ answer }) => {
      try {
        console.log("[WebRTC] Received answer");
        await pc.setRemoteDescription(new RTCSessionDescription(answer));

        for (const c of pendingCandidates.current) {
          await pc.addIceCandidate(c);
        }
        pendingCandidates.current = [];
      } catch (err) {
        console.error("[WebRTC] Error handling answer:", err);
      }
    };

    const handleIceCandidate = async ({ candidate }) => {
      try {
        const ice = new RTCIceCandidate(candidate);
        if (pc.remoteDescription) {
          await pc.addIceCandidate(ice);
        } else {
          pendingCandidates.current.push(ice);
        }
      } catch (err) {
        if (!ignoreOfferRef.current) {
          console.error("[WebRTC] Error adding ICE candidate:", err);
        }
      }
    };

    socket.on("webrtc-offer", handleOffer);
    socket.on("webrtc-answer", handleAnswer);
    socket.on("webrtc-ice-candidate", handleIceCandidate);

    setPcVersion((v) => v + 1);

    // Cleanup
    return () => {
      console.log("[WebRTC] Cleaning up PeerConnection");
      socket.off("webrtc-offer", handleOffer);
      socket.off("webrtc-answer", handleAnswer);
      socket.off("webrtc-ice-candidate", handleIceCandidate);
      pc.close();
      peerConnectionRef.current = null;
      setRemoteStream(null);
      remoteStreamRef.current = null;
      setWebrtcStatus("new");
      pendingCandidates.current = [];
      offeredCandidateSocketIdRef.current = null;
      makingOfferRef.current = false;
      ignoreOfferRef.current = false;
    };
  }, [interviewId, user?.id, user?.role, connectionState]);

  // ─── Effect 2: Add local tracks to the existing PC ───────────────────
  useEffect(() => {
    const pc = peerConnectionRef.current;
    if (!pc || !localStream || pcVersion === 0) return;

    let cancelled = false;
    const attachTracks = async () => {
      try {
        const needsRenegotiation = await attachLocalTracksToPc(pc, localStream);
        if (cancelled) return;

        if (needsRenegotiation && pc.signalingState === "stable" && !makingOfferRef.current) {
          makingOfferRef.current = true;
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            const socket = getSocket();
            socket.emit("webrtc-offer", { interviewId, offer: pc.localDescription });
            console.log("[WebRTC] Renegotiation offer sent");
          } finally {
            makingOfferRef.current = false;
          }
        }
      } catch (err) {
        if (!cancelled) {
          console.error("[WebRTC] Failed to attach local tracks:", err);
        }
      }
    };

    attachTracks();
    return () => {
      cancelled = true;
    };
  }, [localStream, pcVersion, interviewId]);

  // ─── Effect 3: Interviewer creates offer when candidate is present ───
  // Uses roomState.participants (React state) instead of socket events
  // to avoid timing issues with React Strict Mode double-mounting.
  useEffect(() => {
    const pc = peerConnectionRef.current;
    if (pcVersion === 0 || !pc) return;
    if (user?.role !== "interviewer") return;

    const candidate = (roomState?.participants || []).find(
      (p) => p.role === "candidate" && p.userId !== user?.id
    );
    if (!candidate) {
      offeredCandidateSocketIdRef.current = null;
      return;
    }

    if (offeredCandidateSocketIdRef.current === candidate.socketId) return;
    offeredCandidateSocketIdRef.current = candidate.socketId;

    const createOffer = async () => {
      makingOfferRef.current = true;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const socket = getSocket();
        socket.emit("webrtc-offer", { interviewId, offer: pc.localDescription });
        console.log("[WebRTC] Offer sent");
      } catch (err) {
        console.error("[WebRTC] Error creating offer:", err);
        offeredCandidateSocketIdRef.current = null; // allow retry
      } finally {
        makingOfferRef.current = false;
      }
    };

    createOffer();
  }, [pcVersion, roomState.participants, user?.id, user?.role, interviewId]);

  // ─── Effect 4: Clear remote stream when the other person leaves ──────
  useEffect(() => {
    const otherCount = (roomState?.participants || []).filter(
      (p) => p.userId !== user?.id
    ).length;

    if (otherCount === 0 && remoteStream) {
      setRemoteStream(null);
      remoteStreamRef.current = new MediaStream();
    }
  }, [roomState.participants, user?.id, remoteStream]);

  return { remoteStream, webrtcStatus };
};
