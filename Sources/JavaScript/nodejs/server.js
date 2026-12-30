var woopsaUtils = require('./woopsa-utils');
var exceptions = require('./exceptions');
var types = require('./types')
var adapter = require('./adapter');
var reflector = require('./reflector');
var subscriptionService = require('./extensions/subscription-service');
var multiRequest = require('./extensions/multi-request');

var http = require('http');
var express = require('express');
var bodyParser = require('body-parser');
var basicAuth = require('basic-auth');

/**
 * @class  Constructor for a WoopsaServer using a specified element and the
 * passed options.
 * Because Woopsa uses Express 4.0, you can give this constructor an
 * already existing Express server and it will just add its own routes
 * to your app.
 * The available options are:
 *  - {Object} expressApp       (optional) An already existing express app
 *                              onto which the Woopsa server will add its
 *                              routes. 
 *                              If not present, the Woopsa server will create
 *                              an express app itself. 
 *                              Default: null
 *  - {Number} port             The port to run the Woopsa server on, if
 *                              expressApp is not specified. Otherwise this
 *                              is ignored. 
 *                              Default: 80.
 *  - {String} pathPrefix       The path with which all Woopsa paths will 
 *                              start. For example, specifying /woopsa/ will
 *                              make the Woopsa server available on
 *                              /woopsa/meta/
 *                              /woopsa/read/... and so on.
 *                              Default: /woopsa/
 *  - {String|Number} bodyLimit The largest accepted body of a write, invoke or
 *                              MultiRequest, as a number of bytes or a text
 *                              such as "1mb".
 *                              Default: 16mb
 *  - {Function} typer          A function that accepts two parameters:
 *                              path and inferredType. If present, this
 *                              method will be called every time the Woopsa
 *                              object reflector needs to know the type of
 *                              a WoopsaElement, including method arguments.
 *                              This function MUST always return a value. You
 *                              can simply return inferredType if you want to
 *                              let the object reflector take a guess.
 *                              Default: null
 *  - {Function} listenCallback A function to be called when the express app
 *                              is created and the underlying HTTP server is
 *                              listening.
 *  - {Function} checkAuthenticate  A function to be called when you want to
 *                                  enable authentication in Woopsa. It will
 *                                  simply be called with two arguments: 
 *                                  username and password. Return true if the
 *                                  credentials are valid, or false otherwise.
 * @param {Object} element The element to publish through the Woopsa protocol.
 *                         If there is no getItems() function on this object,
 *                         then it means you are trying to publish a regular
 *                         JavaScript object. In that case, the Woopsa server
 *                         will automatically create an Object Reflector, which
 *                         converts any JavaScript object into a WoopsaObject!
 *                         On the other hand, if the getItems() function is 
 *                         available on this object, then the server will consider
 *                         it a WoopsaObject. 
 * @param {Object} options The options (see above)
 */
var Server = function Server(element, options){
    var defaultOptions = {
        port: 80,
        pathPrefix: '/woopsa/',
        expressApp: null,
        typer: null,
        listenCallback: nop,
        checkAuthenticate: null,
        bodyLimit: '16mb'
    }
    options = woopsaUtils.defaults(options, defaultOptions);

    // If there is no express app already, create it
    var expressApp = options.expressApp;
    if ( expressApp === null ){
        expressApp = express();
        this.httpServer = expressApp.listen(options.port, options.listenCallback);
    }else{
        // We have no way of knowing the inner node HTTP server
        this.httpServer = null;
    }

    // Is this already a WoopsaObject?
    if ( typeof element.getItems !== 'undefined' )
        this.element = element;
    else{
        if ( options.typer !== null )
            this.element = new reflector.Reflector(null, element, null, options.typer);
        else
            this.element = new reflector.Reflector(null, element);
    }

    this.element.addItem(new subscriptionService.SubscriptionService(this.element));
    new multiRequest.MultiRequestHandler(this.element);

    // Add some pre-processors
    expressApp.use(options.pathPrefix, this.addHeaders.bind(this));
    if ( options.checkAuthenticate !== null ){
        expressApp.use(options.pathPrefix, this.authenticate.bind(this, options.checkAuthenticate));
    }
    var urlencodedParser = bodyParser.urlencoded({extended: false, limit: options.bodyLimit});

    // Create our 4 basic Woopsa routes
    expressApp.get(new RegExp(options.pathPrefix + "meta(?:/(.*))?$"), this.handleRequest.bind(this, "meta"));
    expressApp.get(new RegExp(options.pathPrefix + "read/(.*)"), this.handleRequest.bind(this, "read"));
    expressApp.post(new RegExp(options.pathPrefix + "write/(.*)"), urlencodedParser, this.handleRequest.bind(this, "write"));
    expressApp.post(new RegExp(options.pathPrefix + "invoke/(.*)"), urlencodedParser, this.handleRequest.bind(this, "invoke"));

    this.options = options;
};

function nop(){ }

Server.prototype.authenticate = function (checkAuthenticate, request, response, next){
    var credentials = basicAuth(request);
    if ( credentials && checkAuthenticate(credentials.name, credentials.pass) ){
        next();
    }else{
        response.set('WWW-Authenticate', 'Basic realm="Woopsa authentication"');
        response.sendStatus(401);
        return;
    }
}

Server.prototype.handleRequest = function (type, request, response){
    var path = "/" + (request.params[0] || "");
    path = woopsaUtils.removeExtraSlashes(path);

    // Detect requests that were cancelled by the client,
    // this happens frequently with subscriptions when the
    // page is refreshed fro example.
    // The request itself also emits "close" once its body has been
    // read (since Node.js 16), so only the response tells the two apart.
    response.on("close", function (){
        if ( !response.writableEnded )
            request.cancelled = true;
    });

    try{
        var element = woopsaUtils.getByPath(this.element, path);
        if ( typeof element === 'undefined' ){
            throw new exceptions.WoopsaNotFoundException("WoopsaElement not found");
        }
        if ( type === "meta" ){
            var result = this.handleMeta(element);
            response.json(result);
        }else if ( type === "read" ){
            result = this.handleRead(element, respond.bind(this, request, response));
        }else if ( type === "write" ){
            // Case-insensitive for value
            var value = (typeof request.body.Value !== 'undefined')?request.body.Value:request.body.value;
            result = this.handleWrite(element, value, respond.bind(this, request, response));
        }else if ( type === "invoke" ){
            this.handleInvoke(element, request.body, respond.bind(this, request, response));
        }
    }catch (e){
        respondError(response, e);
    }
};

function respondError(response, exception){
    var statusCode;
    if ( exception.Type === "WoopsaNotFoundException" ){
        statusCode = 404; // 404 Not found
    }else if ( exception.Type == "WoopsaInvalidOperationException" ){
        statusCode = 400; // 400 Bad request
    }else{
        statusCode = 500; // 500 Internal server error
    }
    var error = woopsaUtils.toError(exception);
    // The status text of HTTP can't contain line breaks or characters outside ASCII
    response.writeHead(statusCode, error.Message.replace(/[^\x20-\x7e]+/g, " "));
    response.end(JSON.stringify(error));
}

function respond(request, response, result, error){
    if ( request.cancelled === true ){
        return;
    }
    if ( typeof error !== 'undefined' ){
        // If error is true, then result should be a WoopsaException
        respondError(response, error);
    }else{
        response.json(result);
    }
}

Server.prototype.handleMeta = function (element){
    if ( typeof element.getItems === 'undefined' ){
        throw new exceptions.WoopsaInvalidOperationException("Cannot get metadata for a non-WoopsaObject " + element.getName());
    }
    return adapter.generateMetaObject(element);
};

Server.prototype.handleRead = function (property, done){
    if ( typeof property.read === 'undefined' ){
        throw new exceptions.WoopsaInvalidOperationException("Cannot read non-WoopsaProperty " + property.getName());
    }
    return adapter.readProperty(property, done);
};

Server.prototype.handleWrite = function (property, value, done){
    if ( typeof property.read === 'undefined' ){
        throw new exceptions.WoopsaInvalidOperationException("Cannot write non-WoopsaProperty " + property.getName());
    }
    return adapter.writeProperty(property, value, done);
};

Server.prototype.handleInvoke = function (method, methodArguments, done){
    if ( typeof method.invoke === 'undefined' ){
        throw new exceptions.WoopsaInvalidOperationException("Cannot invoke non-WoopsaMethod " + method.getName());
    }
    return adapter.invokeMethod(method, methodArguments, done);
};

Server.prototype.addHeaders = function (req, res, next){
    // Woopsa is always in json
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Headers", "Authorization");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    // Max age for caching, in days. Default = 20
    var maxAge = 20;
    res.setHeader("Access-Control-Max-Age", maxAge * 24 * 3600);
    next();
}

exports.Server = Server;