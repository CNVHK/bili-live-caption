using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

// Native Messaging host for the Bilibili live-caption extension.
// Compiles to a Windows GUI subsystem exe (/target:winexe) so it never shows a console window.
// Protocol: 4-byte little-endian length + UTF-8 JSON, one request per launch.
//
//   {"cmd":"status"}  -> is the local server running?
//   {"cmd":"ensure"}  -> start it if needed (serialized by a named mutex)
//   {"cmd":"stop"}    -> ask it to shut down
static class Program
{
    const string Port = "8765";
    const string MutexName = @"Local\BiliLiveCaptionEnsure";
    const int HealthTimeoutMs = 25000;

    static string BaseDir = AppDomain.CurrentDomain.BaseDirectory;

    [STAThread]
    static int Main()
    {
        string request = ReadMessage();
        string command = ExtractJsonString(request, "cmd");
        if (string.IsNullOrEmpty(command)) command = "status";

        string response;
        try
        {
            switch (command)
            {
                case "ensure": response = Ensure(); break;
                case "stop": response = Stop(); break;
                default: response = Status(); break;
            }
        }
        catch (Exception ex)
        {
            response = "{\"ok\":false,\"error\":" + Quote(ex.Message) + "}";
        }

        WriteMessage(response);
        return 0;
    }

    // ------------------------------------------------------------ protocol ---
    static string ReadMessage()
    {
        Stream input = Console.OpenStandardInput();
        byte[] lengthBytes = new byte[4];
        if (ReadExact(input, lengthBytes, 4) < 4) return null;
        int length = BitConverter.ToInt32(lengthBytes, 0);
        if (length <= 0 || length > 1024 * 1024) return null;
        byte[] payload = new byte[length];
        if (ReadExact(input, payload, length) < length) return null;
        return Encoding.UTF8.GetString(payload);
    }

    static int ReadExact(Stream stream, byte[] buffer, int count)
    {
        int offset = 0;
        while (offset < count)
        {
            int read = stream.Read(buffer, offset, count - offset);
            if (read <= 0) break;
            offset += read;
        }
        return offset;
    }

    static void WriteMessage(string json)
    {
        byte[] data = Encoding.UTF8.GetBytes(json);
        Stream output = Console.OpenStandardOutput();
        output.Write(BitConverter.GetBytes(data.Length), 0, 4);
        output.Write(data, 0, data.Length);
        output.Flush();
    }

    // ----------------------------------------------------------------- json ---
    static string ExtractJsonString(string json, string key)
    {
        if (string.IsNullOrEmpty(json)) return null;
        string needle = "\"" + key + "\"";
        int index = json.IndexOf(needle, StringComparison.Ordinal);
        if (index < 0) return null;
        index = json.IndexOf(':', index + needle.Length);
        if (index < 0) return null;
        index = json.IndexOf('"', index + 1);
        if (index < 0) return null;
        int end = json.IndexOf('"', index + 1);
        if (end < 0) return null;
        return json.Substring(index + 1, end - index - 1);
    }

    static string Quote(string text)
    {
        if (text == null) return "null";
        var builder = new StringBuilder("\"");
        foreach (char ch in text)
        {
            switch (ch)
            {
                case '"': builder.Append("\\\""); break;
                case '\\': builder.Append("\\\\"); break;
                case '\n': builder.Append("\\n"); break;
                case '\r': builder.Append("\\r"); break;
                case '\t': builder.Append("\\t"); break;
                default:
                    if (ch < ' ') builder.Append("\\u").Append(((int)ch).ToString("x4"));
                    else builder.Append(ch);
                    break;
            }
        }
        return builder.Append('"').ToString();
    }

    // ---------------------------------------------------------------- http ---
    static string Http(string path, bool post, int timeoutMs)
    {
        var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + Port + path);
        request.Timeout = timeoutMs;
        request.Proxy = null;
        request.KeepAlive = false;
        if (post)
        {
            request.Method = "POST";
            request.ContentType = "application/json";
            byte[] body = Encoding.UTF8.GetBytes("{}");
            request.ContentLength = body.Length;
            using (Stream stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
        }
        using (var response = (HttpWebResponse)request.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            return reader.ReadToEnd();
    }

    static bool IsRunning()
    {
        try
        {
            string health = Http("/health", false, 1200);
            return health.IndexOf("\"ok\"", StringComparison.Ordinal) >= 0
                && health.IndexOf("true", StringComparison.Ordinal) >= 0;
        }
        catch
        {
            return false;
        }
    }

    static string Status()
    {
        bool running = IsRunning();
        return "{\"ok\":true,\"running\":" + (running ? "true" : "false") + ",\"port\":" + Port + "}";
    }

    // -------------------------------------------------------------- python ---
    static string PythonPath()
    {
        string configured = Path.Combine(BaseDir, "python-path.txt");
        if (File.Exists(configured))
        {
            string path = File.ReadAllText(configured).Trim();
            if (path.Length > 0 && File.Exists(path)) return path;
        }
        return "python.exe";
    }

    /// <summary>优先用 pythonw.exe：它没有控制台，绝不会弹黑窗。</summary>
    static string LauncherPath(string pythonPath)
    {
        try
        {
            string directory = Path.GetDirectoryName(pythonPath);
            string name = Path.GetFileName(pythonPath);
            if (string.IsNullOrEmpty(directory) || string.IsNullOrEmpty(name)) return pythonPath;
            if (name.Equals("pythonw.exe", StringComparison.OrdinalIgnoreCase)) return pythonPath;
            string windowless = Path.Combine(directory, "pythonw.exe");
            if (File.Exists(windowless)) return windowless;
        }
        catch
        {
            // 路径异常就退回原样
        }
        return pythonPath;
    }

    // ------------------------------------------------------------- actions ---
    static string Ensure()
    {
        if (IsRunning()) return Status();

        using (var mutex = new Mutex(false, MutexName))
        {
            bool owned = false;
            try
            {
                try { owned = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                catch (AbandonedMutexException) { owned = true; }

                // 拿到锁后再确认一次：另一个 host 可能刚把服务拉起来
                if (IsRunning()) return Status();

                string python = PythonPath();
                string launcher = LauncherPath(python);
                string server = Path.Combine(BaseDir, "..", "server", "server.py");
                server = Path.GetFullPath(server);
                if (!File.Exists(server))
                    return "{\"ok\":false,\"running\":false,\"error\":" + Quote("找不到 " + server) + "}";

                var startInfo = new ProcessStartInfo
                {
                    FileName = launcher,
                    Arguments = "\"" + server + "\" --log-file \"" + Path.Combine(BaseDir, "server-run.log") + "\"",
                    WorkingDirectory = Path.GetDirectoryName(server),
                    // 用 ShellExecute 启动：子进程不会继承 native messaging 的 stdio 管道，
                    // 否则浏览器/测试工具会一直等不到 EOF。
                    UseShellExecute = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                try
                {
                    Process.Start(startInfo);
                }
                catch (Exception ex)
                {
                    return "{\"ok\":false,\"running\":false,\"error\":" + Quote("启动失败：" + ex.Message) + "}";
                }

                DateTime deadline = DateTime.UtcNow.AddMilliseconds(HealthTimeoutMs);
                while (DateTime.UtcNow < deadline)
                {
                    Thread.Sleep(400);
                    if (IsRunning()) return Status();
                }
                return "{\"ok\":false,\"running\":false,\"error\":" + Quote("服务启动超时，见 native-host\\server-run.log") + "}";
            }
            finally
            {
                if (owned) mutex.ReleaseMutex();
            }
        }
    }

    static string Stop()
    {
        if (!IsRunning()) return "{\"ok\":true,\"running\":false,\"message\":\"服务本来就没在跑\"}";
        try
        {
            Http("/api/shutdown", true, 3000);
        }
        catch
        {
            // 已经退了也算成功
        }
        for (int i = 0; i < 20; i++)
        {
            Thread.Sleep(250);
            if (!IsRunning()) return "{\"ok\":true,\"running\":false,\"message\":\"已停止\"}";
        }
        return "{\"ok\":false,\"running\":true,\"error\":\"服务未在 5 秒内退出\"}";
    }
}
