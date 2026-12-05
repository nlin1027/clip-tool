# Long-lived desktop helper for the recorder. Blocks in a Windows message loop (no polling).
# stdout: one JSON object per line. stdin: nudge | sound-ok | sound-fail | stats | quit.
# Exits when stdin closes or the parent process ends.
param(
    [Parameter(Mandatory = $true)][int]$ParentPid,
    [int]$Modifiers = 0,
    [int]$VirtualKey = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System, System.Windows.Forms -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class ClipHelper {
    const int WM_DISPLAYCHANGE = 0x007E, WM_POWERBROADCAST = 0x0218, WM_HOTKEY = 0x0312,
              WM_WTSSESSION_CHANGE = 0x02B1, WM_COMMAND_FROM_STDIN = 0x8001;
    const int CMD_NUDGE = 1, CMD_OK = 2, CMD_FAIL = 3, CMD_STATS = 4, CMD_QUIT = 5;
    const uint MOD_NOREPEAT = 0x4000;

    [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")] static extern IntPtr RegisterPowerSettingNotification(IntPtr h, ref Guid setting, int flags);
    [DllImport("wtsapi32.dll")] static extern bool WTSRegisterSessionNotification(IntPtr h, int flags);
    [DllImport("wtsapi32.dll")] static extern bool WTSUnRegisterSessionNotification(IntPtr h);

    static readonly object outputLock = new object();

    static void Say(string json) {
        lock (outputLock) {
            try { Console.Out.WriteLine(json); Console.Out.Flush(); }
            catch (IOException) { Environment.Exit(0); }
        }
    }

    static void Event(string name) { Say("{\"event\":\"" + name + "\"}"); }

    // A hidden top-level window: unlike a message-only window it receives broadcasts.
    class Listener : NativeWindow {
        static Guid displayState = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47");
        bool displayOff;
        readonly Nudger nudger = new Nudger();
        readonly SoundPlayer ok = Tone(new int[] { 880, 1320 }, 90);
        readonly SoundPlayer fail = Tone(new int[] { 330, 262 }, 180);

        public Listener() {
            CreateHandle(new CreateParams());
            WTSRegisterSessionNotification(Handle, 0);
            RegisterPowerSettingNotification(Handle, ref displayState, 0);
        }

        protected override void WndProc(ref Message m) {
            if (m.Msg == WM_HOTKEY) Event("hotkey");
            else if (m.Msg == WM_DISPLAYCHANGE) Event("display-change");
            else if (m.Msg == WM_WTSSESSION_CHANGE) {
                if ((int)m.WParam == 7) Event("lock");
                else if ((int)m.WParam == 8) Event("unlock");
            }
            else if (m.Msg == WM_POWERBROADCAST) Power((int)m.WParam, m.LParam);
            else if (m.Msg == WM_COMMAND_FROM_STDIN) Command((int)m.WParam);
            base.WndProc(ref m);
        }

        void Power(int kind, IntPtr data) {
            if (kind == 0x0004) Event("sleep");
            else if (kind == 0x0007 || kind == 0x0012) Event("wake");
            else if (kind == 0x8013 && data != IntPtr.Zero) {
                // POWERBROADCAST_SETTING: GUID, DWORD length, data. 0 = display off.
                if ((Guid)Marshal.PtrToStructure(data, typeof(Guid)) != displayState) return;
                bool off = Marshal.ReadByte(data, 20) == 0;
                if (off == displayOff) return;
                displayOff = off;
                Event(off ? "display-off" : "display-on");
            }
        }

        void Command(int command) {
            try {
                if (command == CMD_NUDGE) nudger.Nudge();
                else if (command == CMD_OK) ok.Play();
                else if (command == CMD_FAIL) fail.Play();
                else if (command == CMD_STATS) Stats();
                else if (command == CMD_QUIT) Application.ExitThread();
            } catch (Exception e) {
                Console.Error.WriteLine(e.Message);
            }
        }

        static void Stats() {
            using (Process me = Process.GetCurrentProcess()) {
                Say(string.Format(CultureInfo.InvariantCulture,
                    "{{\"event\":\"stats\",\"workingSetMb\":{0:F1},\"privateMb\":{1:F1},\"cpuMs\":{2:F0}{3}",
                    me.WorkingSet64 / 1048576.0, me.PrivateMemorySize64 / 1048576.0, me.TotalProcessorTime.TotalMilliseconds, "}"));
            }
        }

        public void Close() {
            UnregisterHotKey(Handle, 1);
            WTSUnRegisterSessionNotification(Handle);
            nudger.DestroyHandle();
            DestroyHandle();
        }
    }

    // A 1x1, practically transparent, click-through window that never takes focus. Changing its
    // opacity makes the compositor produce a new frame. It is hidden again shortly afterwards.
    class Nudger : NativeWindow {
        readonly System.Windows.Forms.Timer hide = new System.Windows.Forms.Timer();
        bool flip;

        public Nudger() {
            CreateParams p = new CreateParams();
            p.Style = unchecked((int)0x80000000);                    // WS_POPUP
            p.ExStyle = 0x8 | 0x20 | 0x80 | 0x80000 | 0x08000000;    // topmost, transparent, tool, layered, no-activate
            p.X = 0; p.Y = 0; p.Width = 1; p.Height = 1;
            CreateHandle(p);
            hide.Interval = 1500;
            hide.Tick += delegate { hide.Stop(); ShowWindow(Handle, 0); };
        }

        public void Nudge() {
            flip = !flip;
            SetLayeredWindowAttributes(Handle, 0, (byte)(flip ? 2 : 1), 2);
            ShowWindow(Handle, 4);                                    // SW_SHOWNOACTIVATE
            hide.Stop();
            hide.Start();
        }
    }

    // A short, quiet two-note sound built in memory.
    static SoundPlayer Tone(int[] notes, int milliseconds) {
        const int rate = 22050;
        int perNote = rate * milliseconds / 1000;
        int bytes = notes.Length * perNote * 2;
        MemoryStream stream = new MemoryStream();
        BinaryWriter w = new BinaryWriter(stream);
        w.Write(Encoding.ASCII.GetBytes("RIFF")); w.Write(36 + bytes); w.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
        w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(rate); w.Write(rate * 2); w.Write((short)2); w.Write((short)16);
        w.Write(Encoding.ASCII.GetBytes("data")); w.Write(bytes);
        foreach (int hz in notes) {
            for (int i = 0; i < perNote; i++) {
                double fade = Math.Min(1.0, Math.Min(i, perNote - i) / (rate * 0.01));
                w.Write((short)(Math.Sin(2 * Math.PI * hz * i / rate) * 5000 * fade));
            }
        }
        w.Flush();
        stream.Position = 0;
        SoundPlayer player = new SoundPlayer(stream);
        player.Load();
        return player;
    }

    public static void Run(int parentPid, uint modifiers, uint vk) {
        Process parent = Process.GetProcessById(parentPid);
        Listener window = new Listener();
        IntPtr handle = window.Handle;
        int error = 0;
        if (vk != 0 && !RegisterHotKey(handle, 1, modifiers | MOD_NOREPEAT, vk)) error = Marshal.GetLastWin32Error();

        Thread input = new Thread(delegate () {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
                int command = line == "nudge" ? CMD_NUDGE : line == "sound-ok" ? CMD_OK : line == "sound-fail" ? CMD_FAIL
                    : line == "stats" ? CMD_STATS : line == "quit" ? CMD_QUIT : 0;
                if (command != 0) PostMessage(handle, WM_COMMAND_FROM_STDIN, (IntPtr)command, IntPtr.Zero);
            }
            PostMessage(handle, WM_COMMAND_FROM_STDIN, (IntPtr)CMD_QUIT, IntPtr.Zero);
        });
        input.IsBackground = true;
        input.Start();

        Thread watch = new Thread(delegate () {
            parent.WaitForExit();
            PostMessage(handle, WM_COMMAND_FROM_STDIN, (IntPtr)CMD_QUIT, IntPtr.Zero);
        });
        watch.IsBackground = true;
        watch.Start();

        Say("{\"event\":\"ready\",\"hotkeyError\":" + error + "}");
        Application.Run();
        window.Close();
    }
}
'@
[ClipHelper]::Run($ParentPid, [uint32]$Modifiers, [uint32]$VirtualKey)
# The stdin reader may still be blocked; end the process without waiting for it.
[Environment]::Exit(0)
