import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase, configured } from './supabase';
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';

// Meetup spot. Set VITE_DEST_LAT / VITE_DEST_LNG in your .env (placeholder values below).
const DEST = {
  lat: Number(import.meta.env.VITE_DEST_LAT ?? 0),
  lng: Number(import.meta.env.VITE_DEST_LNG ?? 0),
};
const MAPS_URL = `https://www.google.com/maps/dir/?api=1&destination=${DEST.lat}%2C${DEST.lng}`;
// Latest signed APK, published by the "Build CNTN Android APK" GitHub Action.
// Set VITE_APK_URL to your own GitHub release link, e.g.
// https://github.com/YOUR-USERNAME/YOUR-REPO/releases/latest/download/CNTN.apk
const APK_URL = import.meta.env.VITE_APK_URL || '#';
// Which status buttons also send a push notification to the rest of the gang.
// Options: 'coming', 'there', 'home', 'idle'. Remove one to make it silent.
// (The function only supports 'coming' and 'there' unless extended.)
const NOTIFY_STATUSES = ['coming', 'there'];
const statusLabel = { idle: '👀 Not decided', coming: '🏃 Coming', there: '☕ At CNTN', home: '🏠 Going home' };

export default function LiveApp() {
  const [user, setUser] = useState(null);
  const [member, setMember] = useState(null);
  const [members, setMembers] = useState([]);
  const [statuses, setStatuses] = useState([]);
  const [events, setEvents] = useState([]);
  const [maintenance, setMaintenance] = useState(null);
  const [maintenanceAdmin, setMaintenanceAdmin] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [eta, setEta] = useState(10);
  const [msg, setMsg] = useState('Connecting to your private gang…');
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const actionLock = useRef(false);
  const pushLock = useRef(false);
  const [position, setPosition] = useState(null);
  const [sharing, setSharing] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushReady, setPushReady] = useState(false);
  const [pushSupported, setPushSupported] = useState(false);
  const [updateNeeded, setUpdateNeeded] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  // Chai Roulette: local animation + shared result in the existing announcements feed.
  const [rouletteRotation, setRouletteRotation] = useState(0);
  const [rouletteBusy, setRouletteBusy] = useState(false);
  const [rouletteWinner, setRouletteWinner] = useState(null);
  const rouletteLock = useRef(false);

  const vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY || '';

  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      const hasNativePush = Capacitor.isPluginAvailable('PushNotifications');
      setPushSupported(hasNativePush);
      // Old APKs were built without the native push plugin: show the update popup.
      if (!hasNativePush) setUpdateNeeded(true);
      return;
    }
    const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator &&
      'PushManager' in window && 'Notification' in window;
    setPushSupported(supported);
    if (!supported) return;
    navigator.serviceWorker.register('/sw.js')
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setPushReady(Boolean(sub)))
      .catch((err) => setMsg(`Push setup: ${err.message}`));
  }, []);

  // Show a message when a push arrives while the app is open (Android hides it otherwise).
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('PushNotifications')) return;
    let handle;
    let cancelled = false;
    PushNotifications.addListener('pushNotificationReceived', (n) => {
      setMsg(`🔔 ${n.title || 'CNTN'}${n.body ? ' — ' + n.body : ''}`);
    }).then((h) => { if (cancelled) h.remove(); else handle = h; }).catch(() => {});
    return () => { cancelled = true; handle?.remove(); };
  }, []);

  // Remember notifications across app opens: if this phone already allowed them,
  // register again silently (also refreshes the Firebase token if it changed).
  useEffect(() => {
    if (!member?.id || !user?.id || !supabase) return;
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('PushNotifications')) return;
    let cancelled = false;
    (async () => {
      try {
        const perm = await PushNotifications.checkPermissions();
        if (cancelled || perm.receive !== 'granted') return;
        await registerNativePush();
      } catch (err) {
        console.error('Silent push registration failed', err);
        if (!cancelled) setMsg(`Notification setup problem: ${err?.message || JSON.stringify(err)}`);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member?.id, member?.group_id, user?.id]);

  function base64UrlToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = window.atob(base64);
    return Uint8Array.from([...raw].map((char) => char.charCodeAt(0)));
  }

  // Registers this phone with Firebase and saves its token in Supabase.
  async function registerNativePush() {
    let resolveRegistration;
    let rejectRegistration;
    const registrationResult = new Promise((resolve, reject) => {
      resolveRegistration = resolve;
      rejectRegistration = reject;
    });

    const registrationListener = await PushNotifications.addListener('registration', async ({ value }) => {
      try {
        const { error } = await supabase.from('device_push_tokens').upsert({
          member_id: user.id,
          group_id: member.group_id,
          token: value,
          platform: 'android',
          updated_at: new Date().toISOString()
        }, { onConflict: 'token' });
        if (error) throw error;
        setPushReady(true);
        resolveRegistration();
      } catch (err) {
        rejectRegistration(err);
      }
    });

    const errorListener = await PushNotifications.addListener('registrationError', (err) => {
      console.error('CNTN FCM REGISTRATION ERROR:', JSON.stringify(err));
      rejectRegistration(new Error(JSON.stringify(err)));
    });

    try {
      if (Capacitor.getPlatform() === 'android') {
        await PushNotifications.createChannel({
          id: 'cntn_alerts',
          name: 'CNTN Alerts',
          description: 'Calls to assemble the CNTN gang',
          importance: 5,
          visibility: 1,
          sound: 'default'
        });
      }

      await PushNotifications.register();
      await Promise.race([
        registrationResult,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase registration timed out. Check your internet connection and try again.')), 20000))
      ]);
    } finally {
      await registrationListener.remove();
      await errorListener.remove();
    }
  }

  // Turn the Supabase function's error body into readable text.
  async function describeFnError(error) {
    try {
      const body = await error?.context?.json?.();
      if (body?.error) return body.error;
    } catch (_) {}
    return error?.message || String(error);
  }

  async function enableNotifications() {
    if (pushLock.current || !member || !user || !supabase) return;
    pushLock.current = true;
    setPushBusy(true);
    try {
      if (Capacitor.isNativePlatform()) {
        if (!Capacitor.isPluginAvailable('PushNotifications')) {
          setUpdateNeeded(true);
          setUpdateDismissed(false);
          throw new Error('This app version cannot receive notifications. Please install the new CNTN app.');
        }

        // Android 13+ needs the user to allow notifications before registering.
        let permission = await PushNotifications.checkPermissions();
        if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') {
          permission = await PushNotifications.requestPermissions();
        }
        if (permission.receive !== 'granted') {
          throw new Error('Notifications are blocked. Open phone Settings → Apps → CNTN → Notifications and allow them, then try again.');
        }

        await registerNativePush();
        setMsg('🔔 Android notifications enabled on this phone. Ask each gang member to enable them too.');
        return;
      }

      if (!pushSupported) {
        throw new Error('This browser does not support web push. Try a current Chrome/Edge browser on Android, or install CNTN on the iPhone Home Screen first.');
      }
      if (!vapidPublicKey) {
        throw new Error('Web push is not configured: VITE_VAPID_PUBLIC_KEY is missing.');
      }

      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Notification permission was not granted on this device.');
      const registration = await navigator.serviceWorker.register('/sw.js');
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(vapidPublicKey)
        });
      }
      const { error } = await supabase.from('push_subscriptions').upsert({
        member_id: user.id,
        group_id: member.group_id,
        endpoint: subscription.endpoint,
        subscription: subscription.toJSON(),
        updated_at: new Date().toISOString()
      }, { onConflict: 'endpoint' });
      if (error) throw error;
      setPushReady(true);
      setMsg('🔔 Notifications enabled on this device. Ask each gang member to enable them on their own phone too.');
    } catch (err) {
      setMsg(`Could not enable notifications: ${err?.message || String(err)}`);
    } finally {
      pushLock.current = false;
      setPushBusy(false);
    }
  }

  const refresh = useCallback(async (userId = user?.id) => {
    if (!supabase || !userId) return;
    const { data: memberRows, error: memberError } = await supabase
      .from('members').select('id,group_id,display_name,created_at').order('created_at', { ascending: true });
    if (memberError) { setMsg(`Members: ${memberError.message}`); return; }
    const mine = (memberRows || []).find((m) => m.id === userId) || null;
    setMember(mine);
    setMembers(memberRows || []);
    if (!mine) { setStatuses([]); setEvents([]); setMaintenance(null); setMaintenanceAdmin(false); return; }
    const [{ data: maintenanceRow, error: maintenanceError }, { data: adminRow, error: adminError }] = await Promise.all([
      supabase.from('maintenance_settings').select('group_id,enabled,message').eq('group_id', mine.group_id).maybeSingle(),
      supabase.from('maintenance_admins').select('user_id').eq('user_id', userId).eq('group_id', mine.group_id).maybeSingle(),
    ]);
    if (maintenanceError) {
      setMaintenance(null);
      setMsg(`Maintenance status could not be checked: ${maintenanceError.message}`);
    } else {
      setMaintenance(maintenanceRow || { group_id: mine.group_id, enabled: false, message: '' });
    }
    setMaintenanceAdmin(!adminError && Boolean(adminRow));
    const [statusResult, eventResult] = await Promise.all([
      supabase.from('status_updates').select('member_id,group_id,status,eta_minutes,updated_at').eq('group_id', mine.group_id),
      supabase.from('announcements').select('id,group_id,member_id,kind,message,created_at').eq('group_id', mine.group_id).order('created_at', { ascending: false }).limit(20),
    ]);
    if (statusResult.error) setMsg(`Statuses: ${statusResult.error.message}`); else setStatuses(statusResult.data || []);
    if (eventResult.error) setMsg(`Activity: ${eventResult.error.message}`); else setEvents(eventResult.data || []);
  }, [user?.id]);

  useEffect(() => {
    let alive = true;
    async function boot() {
      if (!configured || !supabase) { setMsg('Add your Supabase URL and publishable key to .env, then restart Vite.'); return; }
      const { data, error } = await supabase.auth.getSession();
      if (error) { setMsg(error.message); return; }
      let session = data.session;
      if (!session) {
        const signed = await supabase.auth.signInAnonymously();
        if (signed.error) { setMsg(`Anonymous sign-in failed: ${signed.error.message}`); return; }
        session = signed.data.session;
      }
      if (alive) setUser(session?.user || null);
    }
    boot();
    const { data: authListener } = supabase?.auth.onAuthStateChange((_event, session) => { if (alive) setUser(session?.user || null); }) || { data: { subscription: null } };
    return () => { alive = false; authListener?.subscription?.unsubscribe(); };
  }, []);

  useEffect(() => { if (user) refresh(user.id); }, [user, refresh]);

  useEffect(() => {
    if (!member?.group_id || !supabase) return;
    const channel = supabase.channel(`cntn-live-${member.group_id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'status_updates', filter: `group_id=eq.${member.group_id}` }, () => refresh())
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'announcements', filter: `group_id=eq.${member.group_id}` }, () => refresh())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'maintenance_settings', filter: `group_id=eq.${member.group_id}` }, () => refresh())
      .subscribe();
    const timer = setInterval(() => refresh(), 30000);
    return () => { clearInterval(timer); supabase.removeChannel(channel); };
  }, [member?.group_id, refresh]);

  const myStatus = statuses.find((s) => s.member_id === user?.id);
  const presentMembers = useMemo(() => members.filter((m) => statuses.some((s) => s.member_id === m.id && s.status === 'there')), [members, statuses]);
  const counts = useMemo(() => ({ there: statuses.filter((s) => s.status === 'there').length, coming: statuses.filter((s) => s.status === 'coming').length }), [statuses]);

  async function join(e) {
    e.preventDefault();
    if (actionLock.current) return;
    if (!supabase || !user) { setMsg('Still connecting. Please wait a moment and try again.'); return; }
    actionLock.current = true;
    setBusy(true);
    setBusyAction('join');
    try {
      const { data, error } = await supabase.rpc('join_cntn', { p_name: name.trim(), p_code: code });
      if (error) setMsg(`Couldn't join: ${error.message}`);
      else if (!data) setMsg('That invite code did not match. Check it and try again.');
      else { setMsg('Welcome to the gang ☕'); setCode(''); await refresh(user.id); }
    } catch (err) {
      setMsg(`Couldn't join: ${err?.message || String(err)}`);
    } finally {
      actionLock.current = false;
      setBusyAction('');
      setBusy(false);
    }
  }

  async function updateStatus(nextStatus) {
    if (actionLock.current || !member || !user || !supabase) return;
    actionLock.current = true;
    setBusy(true);
    setBusyAction(`status-${nextStatus}`);
    try {
      const now = new Date().toISOString();
      const { error } = await supabase.from('status_updates').upsert({
        member_id: user.id, group_id: member.group_id, status: nextStatus,
        eta_minutes: nextStatus === 'coming' ? Number(eta) : null,
        location_lat: null, location_lng: null, location_updated_at: null, updated_at: now,
      }, { onConflict: 'member_id' });
      if (error) {
        setMsg(`Status update failed: ${error.message}`);
        return;
      }

      const message = nextStatus === 'coming' ? `${member.display_name} is coming ☕ (~${eta} min)` : nextStatus === 'there' ? `${member.display_name} reached CNTN ☕` : nextStatus === 'home' ? `${member.display_name} is going home 🏠` : `${member.display_name} is undecided 👀`;
      const { error: announcementError } = await supabase.from('announcements').insert({ group_id: member.group_id, member_id: user.id, kind: 'status', message });
      setMsg(announcementError ? `Status saved; activity message failed: ${announcementError.message}` : `Status updated: ${statusLabel[nextStatus]}`);

      // Wait for the push request before re-enabling the buttons, preventing duplicate sends.
      if (NOTIFY_STATUSES.includes(nextStatus)) {
        const { data, error: pushError } = await supabase.functions.invoke('send-assemble-push', { body: { kind: nextStatus, eta: Number(eta) } });
        if (pushError) {
          const detail = await describeFnError(pushError);
          setMsg(`Status saved, but the notification failed: ${detail}`);
        } else if (data?.totalSent === 0) {
          setMsg(`Status updated: ${statusLabel[nextStatus]} (nobody else has notifications enabled yet)`);
        }
      }
      await refresh(user.id);
    } catch (err) {
      setMsg(`Status update failed: ${err?.message || String(err)}`);
    } finally {
      actionLock.current = false;
      setBusyAction('');
      setBusy(false);
    }
  }

  // Sends a notification to this member's own phone only, and shows the real reason if it fails.
  async function sendTest() {
    if (pushLock.current || !member || !user || !supabase) return;
    pushLock.current = true;
    setPushBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('send-assemble-push', { body: { kind: 'test' } });
      if (error) throw new Error(await describeFnError(error));
      if (data?.totalSent > 0) setMsg('✅ Test sent. It should pop up on this phone in a few seconds. If the app is open, the message shows at the bottom.');
      else setMsg(`❌ Test not delivered. ${data?.androidErrors?.[0] || data?.message || 'No device is registered for you.'}`);
    } catch (err) {
      setMsg(`Test failed: ${err?.message || String(err)}`);
    } finally {
      pushLock.current = false;
      setPushBusy(false);
    }
  }

  async function assemble() {
    if (actionLock.current || !member || !user || !supabase) return;
    actionLock.current = true;
    setBusy(true);
    setBusyAction('assemble');
    try {
      const { data, error } = await supabase.functions.invoke('send-assemble-push', { body: {} });
      if (error) throw new Error(await describeFnError(error));
      setMsg(data?.totalSent === 0 && data?.androidErrors?.[0]
        ? `📣 Posted, but delivery failed: ${data.androidErrors[0]}`
        : (data?.message || '📣 Assemble request sent. Only members who enabled notifications can receive push alerts.'));
      await refresh(user.id);
    } catch (err) {
      setMsg(`Couldn't send push notification: ${err?.message || String(err)}. Check that the push Edge Function is deployed and its secrets are set.`);
    } finally {
      actionLock.current = false;
      setBusyAction('');
      setBusy(false);
    }
  }

  async function spinChaiRoulette() {
    if (rouletteLock.current || busy || !member || !user || !supabase) return;
    if (!presentMembers.length) {
      setMsg('Nobody is marked At CNTN right now. Ask everyone who is present to tap ☕ At CNTN first!');
      return;
    }

    rouletteLock.current = true;
    setRouletteBusy(true);
    setRouletteWinner(null);

    try {
      const winnerIndex = Math.floor(Math.random() * presentMembers.length);
      const winner = presentMembers[winnerIndex];
      const sliceAngle = 360 / presentMembers.length;
      // The wheel's pointer is at 12 o'clock; align the selected slice under it.
      const alignment = (360 - ((winnerIndex + 0.5) * sliceAngle) % 360) % 360;
      setRouletteRotation((current) => current + 360 * 6 + alignment);

      // Match the CSS wheel transition duration below.
      await new Promise((resolve) => setTimeout(resolve, 4300));

      const message = `🎡 CHAI ROULETTE: ${winner.display_name} is the Chai Sponsor today! ☕😂`;
      const { error } = await supabase.from('announcements').insert({
        group_id: member.group_id,
        member_id: user.id,
        kind: 'roulette',
        message
      });
      if (error) throw error;

      setRouletteWinner(winner.display_name);
      setMsg(message);
      await refresh(user.id);
    } catch (err) {
      setMsg(`Roulette couldn't save the result: ${err?.message || String(err)}`);
    } finally {
      rouletteLock.current = false;
      setRouletteBusy(false);
    }
  }

  function getLocation() {
    if (!navigator.geolocation) { setMsg('Location is unavailable in this browser. You can still use a manual ETA.'); return; }
    setSharing(true);
    navigator.geolocation.getCurrentPosition((p) => {
      setPosition({ lat: p.coords.latitude, lng: p.coords.longitude }); setSharing(false);
      setMsg('📍 Location checked on this device only. No GPS coordinates are uploaded. Use Maps for road directions and set a manual ETA.');
    }, (e) => { setSharing(false); setMsg(e.code === 1 ? 'Location permission denied. Manual ETA still works.' : `Could not read location: ${e.message}`); }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 });
  }
  const distance = position ? Math.round(6371 * 2 * Math.asin(Math.sqrt(Math.sin((DEST.lat - position.lat) * Math.PI / 360) ** 2 + Math.cos(position.lat * Math.PI / 180) * Math.cos(DEST.lat * Math.PI / 180) * Math.sin((DEST.lng - position.lng) * Math.PI / 360) ** 2)) * 10) / 10 : null;

  async function toggleMaintenance() {
    if (!maintenanceAdmin || !member || !user || !supabase || maintenanceBusy) return;
    setMaintenanceBusy(true);
    try {
      const nextEnabled = !maintenance?.enabled;
      const { data, error } = await supabase.from('maintenance_settings').update({
        enabled: nextEnabled,
        updated_by: user.id,
        updated_at: new Date().toISOString(),
      }).eq('group_id', member.group_id).select('group_id,enabled,message').single();
      if (error) throw error;
      setMaintenance(data);
      setMsg(nextEnabled ? 'CNTN maintenance mode is ON. Status updates and push alerts are paused.' : 'CNTN maintenance mode is OFF. The app is back online.');
    } catch (err) {
      setMsg(`Could not change maintenance mode: ${err?.message || String(err)}`);
    } finally {
      setMaintenanceBusy(false);
    }
  }

  if (member && maintenance?.enabled) {
    return <main className="app-shell" style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <section className="section" style={{ width: '100%', maxWidth: 440, textAlign: 'center', padding: 28 }}>
        <div style={{ fontSize: 48, marginBottom: 12 }}>🛠️</div>
        <span className="section-kicker">CNTN · TEMPORARILY PAUSED</span>
        <h2 style={{ margin: '12px 0', color: '#f5ece0' }}>Under maintenance</h2>
        <p style={{ color: '#b9ad9e', lineHeight: 1.6 }}>{maintenance.message || 'The app is temporarily under maintenance. Please check back soon.'}</p>
        <p style={{ color: '#8f8376', fontSize: 12 }}>Your gang data and status history are safe. No status changes or push alerts will be sent during maintenance.</p>
        {maintenanceAdmin && <button className="assemble-button" onClick={toggleMaintenance} disabled={maintenanceBusy}>{maintenanceBusy ? 'WORKING…' : '🔓 TURN MAINTENANCE OFF'}</button>}
      </section>
    </main>;
  }

  return <main className="app-shell">
    {maintenanceAdmin && <div style={{ position: 'fixed', bottom: 14, left: 12, right: 12, zIndex: 900, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
      <button className="assemble-button" onClick={toggleMaintenance} disabled={maintenanceBusy} style={{ pointerEvents: 'auto', maxWidth: 360, width: '100%', boxShadow: '0 8px 30px rgba(0,0,0,0.45)' }}>
        {maintenanceBusy ? 'WORKING…' : '🔒 TURN MAINTENANCE ON'}
      </button>
    </div>}
    {updateNeeded && !updateDismissed && <div role="dialog" aria-modal="true" aria-label="App update required" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.78)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <div style={{ background: '#241d16', border: '1px solid #6b5238', borderRadius: 20, padding: 22, maxWidth: 380, width: '100%', color: '#f5ece0', boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }}>
        <div style={{ fontSize: 36, textAlign: 'center' }}>🔔</div>
        <h3 style={{ margin: '8px 0', textAlign: 'center', fontSize: 20 }}>Update required ☕</h3>
        <p style={{ fontSize: 13, lineHeight: 1.5, color: '#d8cbb9', margin: '0 0 10px' }}>This version of CNTN cannot receive chai-call notifications. Please install the new app once.</p>
        <ol style={{ fontSize: 12.5, lineHeight: 1.6, color: '#d8cbb9', paddingLeft: 18, margin: '0 0 14px' }}>
          <li>Tap <strong>Download new app</strong> below.</li>
          <li>Open the downloaded file and tap Install. If Android asks, allow "install unknown apps".</li>
          <li>If it says "App not installed", first uninstall the old CNTN app, then install again.</li>
          <li>Open the new app, join with your nickname + gang code, and tap <strong>Enable notifications</strong>.</li>
        </ol>
        <a href={APK_URL} target="_blank" rel="noreferrer" className="assemble-button" style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }}>⬇️ DOWNLOAD NEW APP</a>
        <button type="button" className="location-button" style={{ marginTop: 10 }} onClick={() => setUpdateDismissed(true)}>Later</button>
      </div>
    </div>}
    <header className="topbar"><div className="brand-mark">☕</div><div className="brand-copy"><div className="eyebrow">PRIVATE GANG APP <span className="live-dot" /></div><h1>CNTN ☕</h1><p>Coffee Naa Tea Naa · Chai Attendance</p></div><button className="icon-button" aria-label="Notifications" onClick={enableNotifications} disabled={pushBusy || pushReady}>{pushBusy ? '…' : '🔔'}</button></header>
    <section className="hero-card"><div className="hero-stamp">🔥 DAILY ADDICTION</div><h2>Your gang.<br/><span>Your adda.</span></h2><p>Attendance is optional. Excuses are mandatory.</p><div className="hero-stats"><div><strong>{counts.there}</strong><span>at CNTN</span></div><div className="stat-divider"/><div><strong>{counts.coming}</strong><span>en route</span></div><div className="stat-divider"/><div><strong>{members.length}</strong><span>in the gang</span></div></div></section>
    {!member ? <section className="section"><span className="section-kicker">SECRET CHAI SOCIETY</span><h3>Join the gang 🔐</h3><p style={{ color: '#b9ad9e', fontSize: 12 }}>Nickname + private invite code. No email needed.</p><form onSubmit={join}><input className="name-input" required minLength="2" maxLength="32" placeholder="Your nickname" value={name} onChange={(e) => setName(e.target.value)} /><input className="name-input" style={{ marginTop: 10 }} required minLength="12" maxLength="128" placeholder="Private invite code" value={code} onChange={(e) => setCode(e.target.value)} /><button className="assemble-button" disabled={busy}>{busy ? 'CONNECTING…' : 'JOIN THE CHAI COUNCIL ☕'}</button></form></section> : <>
      <section className="section"><div className="section-heading"><div><span className="section-kicker">HELLO, {member.display_name.toUpperCase()}</span><h3>Where you at, bro?</h3></div><span className="tiny-pill"><span className="green-dot"/> LIVE</span></div><div className="status-grid"><button className="status-action action-coming" disabled={busy} aria-busy={busyAction === 'status-coming'} onClick={() => updateStatus('coming')}>{busyAction === 'status-coming' ? '⏳' : '🏃'} <span>{busyAction === 'status-coming' ? 'UPDATING…' : "I'm coming"}</span><small>{busyAction === 'status-coming' ? 'Please wait' : `ETA: ${eta} min`}</small></button><button className="status-action action-there" disabled={busy} aria-busy={busyAction === 'status-there'} onClick={() => updateStatus('there')}>{busyAction === 'status-there' ? '⏳' : '☕'} <span>{busyAction === 'status-there' ? 'UPDATING…' : 'At CNTN'}</span><small>{busyAction === 'status-there' ? 'Please wait' : 'Attendance marked'}</small></button><button className="status-action action-home" disabled={busy} aria-busy={busyAction === 'status-home'} onClick={() => updateStatus('home')}>{busyAction === 'status-home' ? '⏳' : '🏠'} <span>{busyAction === 'status-home' ? 'UPDATING…' : 'Going home'}</span><small>{busyAction === 'status-home' ? 'Please wait' : 'Bye bye'}</small></button><button className="status-action action-idle" disabled={busy} aria-busy={busyAction === 'status-idle'} onClick={() => updateStatus('idle')}>{busyAction === 'status-idle' ? '⏳' : '👀'} <span>{busyAction === 'status-idle' ? 'UPDATING…' : 'Not decided'}</span><small>{busyAction === 'status-idle' ? 'Please wait' : 'Typical'}</small></button></div><div className="eta-panel"><div className="eta-title"><strong>ETA: {eta} min</strong></div><input className="eta-slider" aria-label="ETA minutes" type="range" min="1" max="90" value={eta} onChange={(e) => setEta(Number(e.target.value))}/><div className="slider-labels"><span>1 min</span><span>90 min</span></div><button className="location-button" onClick={getLocation} disabled={sharing}>{sharing ? 'Checking GPS…' : '📍 Check my location (opt-in)'}</button>{distance !== null && <p style={{ fontSize: 11, color: '#b9ad9e' }}>Straight-line distance: ~{distance} km (not road ETA). Coordinates stay on this phone.</p>}<a href={MAPS_URL} target="_blank" rel="noreferrer" className="location-button" style={{ textDecoration: 'none' }}>🗺️ Open route to CNTN in Maps</a></div></section>
      <section className="section push-panel">
        <span className="section-kicker">PHONE NOTIFICATIONS</span>
        <h3>Don't miss the chai call 🔔</h3>
        <p style={{ color: '#b9ad9e', fontSize: 12 }}>Enable push alerts on this device. Each gang member must enable them on their own phone.</p>
        <button className="location-button" onClick={enableNotifications} disabled={pushBusy || pushReady || !member}>
          {pushBusy ? 'WORKING…' : pushReady ? '✓ NOTIFICATIONS ENABLED' : '🔔 ENABLE NOTIFICATIONS'}
        </button>
         {pushReady && <button className="location-button" style={{ marginTop: 8 }} onClick={sendTest} disabled={pushBusy}>{pushBusy ? '⏳ SENDING TEST…' : '🧪 Send a test to my phone'}</button>}
        {!pushSupported && <p style={{ color: '#ffbd78', fontSize: 11 }}>{Capacitor.isNativePlatform() ? 'This APK needs the native notification update. Install the latest CNTN APK to enable Android push alerts.' : 'Push is supported only in compatible browsers. On iPhone, add CNTN to the Home Screen first.'}</p>}
      </section>
      <section className="section"><div className="section-heading"><div><span className="section-kicker">THE USUAL SUSPECTS</span><h3>Gang status</h3></div></div><div className="people-list">{members.map((m, i) => { const s = statuses.find((x) => x.member_id === m.id); return <article className="person-row" key={m.id}><div className={`avatar avatar-${i % 4}`}>{m.display_name?.[0]?.toUpperCase() || '?'}</div><div className="person-main"><div className="person-name">{m.display_name}{m.id === user?.id ? ' (you)' : ''}</div><div className="person-note">{s?.updated_at ? 'Updated ' + new Date(s.updated_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : 'No status yet'}</div></div><div className="person-right"><span className={'status-chip ' + (s?.status || 'idle')}>{statusLabel[s?.status || 'idle']}</span>{s?.status === 'coming' && <small>~{s.eta_minutes} min (self-reported)</small>}</div></article>; })}</div><button className="assemble-button" disabled={busy} aria-busy={busyAction === 'assemble'} onClick={assemble}>{busyAction === 'assemble' ? '⏳ SENDING… PLEASE WAIT' : '📣 LET’S ASSEMBLE'}</button></section>
      <section className="section roulette-section">
        <div className="section-heading">
          <div><span className="section-kicker">GANG GAME</span><h3>Chai Roulette 🎡</h3></div>
          <span className="tiny-pill">{presentMembers.length} PRESENT</span>
        </div>
        <p style={{ color: '#b9ad9e', fontSize: 12, marginTop: 0 }}>
          Only people who have tapped ☕ At CNTN are in this draw. Coming, home, and undecided members are excluded.
        </p>
        <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0 18px', position: 'relative' }}>
          <div aria-hidden="true" style={{
            position: 'absolute', top: 0, left: '50%', transform: 'translateX(-50%)',
            zIndex: 2, fontSize: 28, lineHeight: 1, filter: 'drop-shadow(0 2px 3px #000)'
          }}>▼</div>
          <div
            role="img"
            aria-label="Chai roulette wheel"
            style={{
              width: 'min(76vw, 290px)', aspectRatio: '1 / 1', borderRadius: '50%', position: 'relative',
              border: '7px solid #d99a4b',
              background: `conic-gradient(${presentMembers.map((_, i) => {
                const colors = ['#d97736', '#e9b65d', '#537c69', '#8b5c91', '#477b91', '#b75d56', '#a67c42', '#687c9a'];
                const start = (i / Math.max(presentMembers.length, 1)) * 100;
                const end = ((i + 1) / Math.max(presentMembers.length, 1)) * 100;
                return `${colors[i % colors.length]} ${start}% ${end}%`;
              }).join(', ')})`,
              boxShadow: '0 10px 28px #0008, inset 0 0 0 3px #fff5',
              transform: `rotate(${rouletteRotation}deg)`,
              transition: rouletteBusy ? 'transform 4.2s cubic-bezier(0.12, 0.72, 0.08, 1)' : 'none',
              display: 'grid', placeItems: 'center'
            }}
          >
            {presentMembers.map((m, i) => {
              const angle = ((i + 0.5) / presentMembers.length) * Math.PI * 2 - Math.PI / 2;
              const left = 50 + 34 * Math.cos(angle);
              const top = 50 + 34 * Math.sin(angle);
              return <span key={m.id} style={{
                position: 'absolute', left: `${left}%`, top: `${top}%`, transform: 'translate(-50%, -50%)',
                maxWidth: '28%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                color: '#fff8e9', fontSize: presentMembers.length > 7 ? 9 : 11, fontWeight: 900,
                textShadow: '0 1px 3px #000, 0 0 5px #000', pointerEvents: 'none'
              }}>{m.display_name}</span>;
            })}
            <div style={{
              width: 76, height: 76, borderRadius: '50%', background: '#211a14',
              border: '3px solid #f2c078', color: '#ffe2b5', display: 'grid',
              placeItems: 'center', textAlign: 'center', fontWeight: 900, fontSize: 13,
              boxShadow: '0 3px 12px #0008'
            }}>☕<br/>CNTN</div>
          </div>
        </div>
        <p style={{ color: '#d9c8b2', fontSize: 11, textAlign: 'center', margin: '0 0 12px' }}>
          {presentMembers.length ? `${presentMembers.length} member${presentMembers.length === 1 ? '' : 's'} marked At CNTN and eligible to win.` : 'Nobody is marked At CNTN yet. The wheel will unlock when someone checks in.'}
        </p>
        <button
          type="button"
          className="assemble-button"
          onClick={spinChaiRoulette}
          disabled={rouletteBusy || busy || presentMembers.length === 0}
          aria-busy={rouletteBusy}
        >
          {rouletteBusy ? '🎡 SPINNING… NO ESCAPING!' : '🎡 SPIN THE CHAI WHEEL'}
        </button>
        {rouletteWinner && !rouletteBusy && <div role="status" style={{
          marginTop: 12, padding: 14, borderRadius: 14, textAlign: 'center',
          background: '#332516', border: '1px solid #b77a37'
        }}>
          <div style={{ fontSize: 24 }}>🏆☕</div>
          <strong style={{ color: '#ffd18c', fontSize: 16 }}>{rouletteWinner}</strong>
          <p style={{ color: '#e4cba8', fontSize: 12, margin: '5px 0 0' }}>CHAI SPONSOR OF THE DAY!</p>
        </div>}
        <p style={{ color: '#8f8376', fontSize: 10, textAlign: 'center', marginBottom: 0 }}>
          Results appear in Gang Activity for everyone. No push alert is sent for a spin.
        </p>
      </section>
      <section className="night-card"><div className="moon">🌙</div><div className="night-copy"><span className="section-kicker">11 PM CHECK-IN</span><h3>Bro… still at CNTN?</h3><p>Push is available after setup; the 11 PM automatic check-in is a separate feature and is not configured yet.</p></div></section>
      <section className="section"><span className="section-kicker">GANG ACTIVITY · LIVE</span><div className="people-list" style={{ marginTop: 10 }}>{events.length ? events.map((e) => <div className="person-row" key={e.id} style={{ fontSize: 12 }}><div style={{ flex: 1 }}>{e.message}</div><small style={{ color: '#a99d8e' }}>{new Date(e.created_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</small></div>) : <div className="person-row">No activity yet. Summon the gang!</div>}</div></section>
    </>}
    {msg && <section className="notice-card">🔔 <span style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{msg}</span></section>}
    <footer>🔒 Invite only · GPS opt-in · GPS coordinates are not uploaded</footer>
  </main>;
}
