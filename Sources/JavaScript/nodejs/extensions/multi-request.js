var adapter = require('../adapter');
var types = require('../types');
var exceptions = require('../exceptions');
var woopsaUtils = require('../woopsa-utils');

/**
 * @class A service that allows clients to make multiple requests
 * at the same time.
 * @param {WoopsaObject} woopsaObject The WoopsaObject that this
 *                                    method will be added to.
 *                                    This should be your root 
 *                                    object.
 */
var MultiRequestHandler = function MultiRequestHandler(woopsaObject){
    this._multiRequest = new types.WoopsaMethodAsync("MultiRequest", "JsonData", multiRequest.bind(this), [
        {"Requests": "JsonData"}
    ]);
    woopsaObject.addMethod(this._multiRequest);

    function multiRequest(requests, done){
        if ( !isArray(requests) ){
            throw new exceptions.WoopsaInvalidOperationException("MultiRequest needs an array of requests.");
        }
        if ( requests.length === 0 ){
            done([]);
            return;
        }
        var results = [];
        var pending = requests.length;
        for ( var i = 0; i < requests.length; i++ ){
            results.push({Id: requests[i].Id});
        }
        for ( var i = 0; i < requests.length; i++ ){
            execute(requests[i], resultCallback.bind(this, i));
        }

        function resultCallback(resultIndex, value, error){
            results[resultIndex].Result = (typeof error !== 'undefined') ? woopsaUtils.toError(error) : value;
            if ( --pending === 0 ){
                done(results);
            }
        }
    }

    // An error belongs to its request, the other requests are still executed
    function execute(request, callback){
        try{
            var element = woopsaUtils.getByPath(woopsaObject, String(request.Path));
            if ( typeof element === 'undefined' ){
                throw new exceptions.WoopsaNotFoundException("WoopsaElement not found for path " + request.Path);
            }
            if ( request.Verb === 'meta' && typeof element.getItems !== 'undefined' ){
                callback(adapter.generateMetaObject(element));
            }else if ( request.Verb === 'read' && typeof element.read !== 'undefined' ){
                adapter.readProperty(element, callback);
            }else if ( request.Verb === 'write' && typeof element.read !== 'undefined' ){
                adapter.writeProperty(element, request.Value, callback);
            }else if ( request.Verb === 'invoke' && typeof element.invoke !== 'undefined' ){
                adapter.invokeMethod(element, request.Arguments, callback);
            }else{
                throw new exceptions.WoopsaInvalidOperationException("Cannot " + request.Verb + " " + request.Path);
            }
        }catch (e){
            callback(undefined, e);
        }
    }
}

function isArray(value){
    return value &&
        typeof value === 'object' &&
        typeof value.length === 'number' &&
        typeof value.splice === 'function' &&
        !(value.propertyIsEnumerable('length'));
}

exports.MultiRequestHandler = MultiRequestHandler;