using System;
using System.Text;

namespace Woopsa
{
    public abstract class BaseAuthenticator : PostRouteProcessor, IRequestProcessor
    {
        [ThreadStatic]
        private static string _currentUserName;

        /// <summary>
        /// This property returns the username provided to authenticate a request within the current 
        /// webserver thread, or null if none. The value is specific to the calling thread, the property
        /// returns a different value in each thread.
        /// </summary>
        public static string CurrentUserName => _currentUserName;

        public BaseAuthenticator(string realm)
        {
            Realm = realm;
        }

        public string Realm { get;}

        public virtual bool Process(HTTPRequest request, HTTPResponse response)
        {
            string username = null;
            string password = null;
            bool authenticated;
            _currentUserName = null;
            if (request.Headers.ContainsKey(HTTPHeader.Authorization))
                TryDecodeCredentials(request.Headers[HTTPHeader.Authorization], out username, out password);
            authenticated = Authenticate(request, username, password);
            if (authenticated)
                _currentUserName = username;
            else
            {
                response.SetHeader(HTTPHeader.WWWAuthenticate, "Basic Realm=\"" + Realm + "\"");
                response.WriteError(HTTPStatusCode.Unauthorized, "Unauthorized");
            }
            return authenticated;
        }

        /// <summary>
        /// Decodes the credentials of the Basic scheme (RFC 7617). Only the first colon separates
        /// the user name from the password, so the password itself can contain colons.
        /// </summary>
        /// <returns>false if the header does not contain valid Basic credentials</returns>
        private static bool TryDecodeCredentials(string header, out string username, out string password)
        {
            username = null;
            password = null;
            string[] parts = header.Split(new[] { ' ' }, 2);
            if (parts.Length != 2 || !parts[0].Equals("Basic", StringComparison.OrdinalIgnoreCase))
                return false;
            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(parts[1].Trim());
            }
            catch (FormatException)
            {
                return false;
            }
            string credentials;
            try
            {
                credentials = new UTF8Encoding(false, true).GetString(bytes);
            }
            catch (DecoderFallbackException)
            {
                // Older clients send ISO-8859-1
                credentials = Encoding.GetEncoding("ISO-8859-1").GetString(bytes);
            }
            int separator = credentials.IndexOf(':');
            if (separator < 0)
                return false;
            username = credentials.Substring(0, separator);
            password = credentials.Substring(separator + 1);
            return true;
        }

        /// <summary>
        /// 
        /// </summary>
        /// <param name="username">null if no valid Authorization received in HTTP headers</param>
        /// <param name="password">null if no valid Authorization received in HTTP headers</param>
        /// <returns></returns>
        protected abstract bool Authenticate(HTTPRequest request, string username, string password);

    }

    public class AuthenticationCheckEventArgs : EventArgs
    {
        public AuthenticationCheckEventArgs(HTTPRequest request, string username, string password)
        {
            Request = request;
            Username = username;
            Password = password;
        }
        public HTTPRequest Request { get; }
        public string Username { get; }
        public string Password { get;  }

        public bool IsAuthenticated { get; set; }
    }

    public delegate void AuthenticationCheck(object sender, AuthenticationCheckEventArgs e);

    public class SimpleAuthenticator : BaseAuthenticator
    {
        public SimpleAuthenticator(string realm, AuthenticationCheck authenticationCheck) :
            base(realm)
        {
            if (authenticationCheck != null)
                AuthenticationCheck = authenticationCheck;
            else
                throw new NotImplementedException("No DoCheck delegate was specified for WWWAuthenticator.");
        }

        protected override bool Authenticate(HTTPRequest request, string username, string password)
        {
            AuthenticationCheckEventArgs eventArgs = new AuthenticationCheckEventArgs(request, 
                username, password);
            eventArgs.IsAuthenticated = false;
            AuthenticationCheck(this, eventArgs);
            return eventArgs.IsAuthenticated;
        }

        private AuthenticationCheck AuthenticationCheck;
    }

}
