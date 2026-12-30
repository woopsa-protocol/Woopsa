using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Threading;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using Woopsa;

namespace WoopsaTest
{
    /// <summary>
    /// Sends requests as other clients do, without the C# client, and checks the raw answers.
    /// </summary>
    [TestClass]
    public class UnitTestServerConformance
    {
        public const int TestingPort = 9999;
        public static string TestingUrl => $"http://localhost:{TestingPort}/woopsa";
        private const string Form = "application/x-www-form-urlencoded";

        private string _city = "Geneva";
        private double _setPoint = 20;
        private WoopsaServer _server;
        private HttpClient _http;

        [TestInitialize]
        public void Start()
        {
            WoopsaObject root = new WoopsaObject(null, "");
            new WoopsaProperty(root, "City", WoopsaValueType.Text,
                (p) => new WoopsaValue(_city), (p, value) => _city = value.AsText);
            new WoopsaProperty(root, "SetPoint", WoopsaValueType.Real,
                (p) => new WoopsaValue(_setPoint), (p, value) => _setPoint = value.ToDouble());
            new WoopsaProperty(root, "Nothing", WoopsaValueType.Null, (p) => WoopsaValue.Null);
            _server = new WoopsaServer(root, TestingPort);
            _http = new HttpClient();
        }

        [TestCleanup]
        public void Stop()
        {
            _http.Dispose();
            _server.Dispose();
        }

        [DataTestMethod]
        [DataRow(Form)]
        [DataRow(Form + "; charset=utf-8")]
        [DataRow(Form + "; Charset=\"UTF-8\"")]
        public void TestFormsAreUtf8(string contentType)
        {
            Post("/write/City", "value=T%C3%BCr", contentType);
            Assert.AreEqual("Tür", _city);
        }

        [TestMethod]
        public void TestFormsInANamedEncoding()
        {
            Post("/write/City", "value=T%FCr", Form + "; charset=ISO-8859-1");
            Assert.AreEqual("Tür", _city);
        }

        [DataTestMethod]
        [DataRow("value=warm")]
        [DataRow("other=1")]
        [DataRow("")]
        public void TestMalformedWriteIsAnErrorOfTheClient(string body)
        {
            JsonElement error = Post("/write/SetPoint", body, Form, HttpStatusCode.BadRequest);
            Assert.AreEqual("WoopsaInvalidOperationException", error.GetProperty("Type").GetString());
            Assert.AreEqual(20, _setPoint);
        }

        [TestMethod]
        public void TestNullIsJsonNull()
        {
            string answer = _http.GetStringAsync(TestingUrl + "/read/Nothing").Result;
            Assert.AreEqual(JsonValueKind.Null, JsonDocument.Parse(answer).RootElement.GetProperty("Value").ValueKind);
            using (WoopsaClient client = new WoopsaClient(TestingUrl))
                Assert.AreEqual(WoopsaValueType.Null, client.ClientProtocol.Read("/Nothing").Type);
        }

        [DataTestMethod]
        [DataRow("2026-12-29")]
        [DataRow("2026-12-29T10:00:00")]
        public void TestTextThatLooksLikeADate(string text)
        {
            string requests = JsonSerializer.Serialize(new[] {
                new { Id = 1, Verb = "write", Path = "/City", Value = text } });
            Post("/invoke/MultiRequest", "Requests=" + Uri.EscapeDataString(requests), Form);
            Assert.AreEqual(text, _city);
            using (WoopsaClient client = new WoopsaClient(TestingUrl))
                Assert.AreEqual(text, client.ClientProtocol.Read("/City").AsText);
        }

        [TestMethod]
        public void TestMultiRequestWriteWithoutValue()
        {
            string requests = "[{\"Id\":1,\"Verb\":\"write\",\"Path\":\"/SetPoint\"}]";
            JsonElement answer = Post("/invoke/MultiRequest", "Requests=" + Uri.EscapeDataString(requests), Form);
            Assert.IsTrue(answer.GetProperty("Value")[0].GetProperty("Result").GetProperty("Error").GetBoolean());
            Assert.AreEqual(20, _setPoint);
        }

        [TestMethod]
        public void TestAcknowledgingAnUndeliveredNotification()
        {
            int channel = Subscribe("/City", out _);
            Assert.AreEqual(1, Wait(channel, 900).GetArrayLength());
            Assert.AreEqual(1, Wait(channel, 900)[0].GetProperty("Id").GetInt32());
        }

        [TestMethod]
        public void TestUnregisterRemovesAllNotificationsOfTheSubscription()
        {
            int channel = Subscribe("/SetPoint", out int first);
            int second = Register(channel, "/City");
            Service("UnregisterSubscription", $"SubscriptionChannel={channel}&SubscriptionId={second}");
            int[] remaining = Wait(channel, 0).EnumerateArray()
                .Select((n) => n.GetProperty("SubscriptionId").GetInt32()).ToArray();
            CollectionAssert.AreEqual(new[] { first }, remaining);
        }

        [TestMethod]
        public void TestNotificationIdsRestart()
        {
            const int last = WoopsaSubscriptionServiceConst.MaximumNotificationId - 1;
            NotificationConcurrentQueue queue = new NotificationConcurrentQueue(10);
            using (var service = new WoopsaSubscriptionServiceImplementation(new WoopsaObject(null, ""), false))
            using (var channel = new WoopsaSubscriptionChannel(service, 10))
            {
                var subscription = new IdleSubscription(channel);
                foreach (int id in new[] { last - 1, last, 1, 2 })
                    queue.Enqueue(subscription, new WoopsaServerNotification(new WoopsaValue(id), 1) { Id = id }, out _);
                int origin = queue.RemoveOlder(last - 2, last, 1);
                Assert.AreEqual(2, queue.Count);
                Assert.AreEqual(1, queue.RemoveOlder(origin, 1, 1));
                Assert.AreEqual(2, queue.PeekNotifications(10).Single().Id);
            }
        }

        [DataTestMethod]
        [DataRow("bob:a:bü", "utf-8", true)]
        [DataRow("bob:a:bü", "ISO-8859-1", true)]
        [DataRow("bob:a", "utf-8", false)]
        [DataRow("bob", "utf-8", false)]
        public void TestBasicCredentials(string credentials, string encoding, bool accepted)
        {
            string parameter = Convert.ToBase64String(Encoding.GetEncoding(encoding).GetBytes(credentials));
            Assert.AreEqual(accepted ? HttpStatusCode.OK : HttpStatusCode.Unauthorized, Login("Basic " + parameter));
        }

        [DataTestMethod]
        [DataRow("Basic")]
        [DataRow("Basic ???")]
        [DataRow("Bearer abc")]
        public void TestMalformedCredentials(string header)
        {
            Assert.AreEqual(HttpStatusCode.Unauthorized, Login(header));
        }

        #region Private Members

        private class IdleSubscription : BaseWoopsaSubscriptionServiceSubscription
        {
            public IdleSubscription(WoopsaSubscriptionChannel channel)
                : base(channel, null, 1, "", TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1)) { }
        }

        private HttpStatusCode Login(string header)
        {
            _server.Authenticator = new SimpleAuthenticator("Test",
                (sender, e) => e.IsAuthenticated = e.Username == "bob" && e.Password == "a:bü");
            var request = new HttpRequestMessage(HttpMethod.Get, TestingUrl + "/read/City");
            request.Headers.TryAddWithoutValidation("Authorization", header);
            return _http.SendAsync(request).Result.StatusCode;
        }

        private JsonElement Post(string path, string body, string contentType,
            HttpStatusCode expected = HttpStatusCode.OK)
        {
            var content = new ByteArrayContent(Encoding.ASCII.GetBytes(body));
            content.Headers.TryAddWithoutValidation("Content-Type", contentType);
            HttpResponseMessage response = _http.PostAsync(TestingUrl + path, content).Result;
            string answer = response.Content.ReadAsStringAsync().Result;
            Assert.AreEqual(expected, response.StatusCode, answer);
            return JsonDocument.Parse(answer).RootElement;
        }

        private JsonElement Service(string method, string body) =>
            Post("/invoke/SubscriptionService/" + method, body, Form).GetProperty("Value");

        private int Subscribe(string path, out int subscription)
        {
            int channel = Service("CreateSubscriptionChannel", "NotificationQueueSize=100").GetInt32();
            subscription = Register(channel, path);
            return channel;
        }

        private int Register(int channel, string path)
        {
            int subscription = Service("RegisterSubscription", $"SubscriptionChannel={channel}" +
                $"&PropertyLink={path}&MonitorInterval=0.02&PublishInterval=0.02").GetInt32();
            Thread.Sleep(300);
            return subscription;
        }

        private JsonElement Wait(int channel, int lastNotificationId) => Service("WaitNotification",
            $"SubscriptionChannel={channel}&LastNotificationId={lastNotificationId}");

        #endregion
    }
}
