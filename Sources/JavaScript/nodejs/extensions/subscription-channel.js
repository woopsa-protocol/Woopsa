var woopsaUtils = require('../woopsa-utils');
var exceptions = require('../exceptions')

/**
 * Default timeout for the WaitNotification method in 
 * milliseconds (normally it is 5000)
 * @type {Number}
 */
var DEFAULT_WAIT_NOTIFICATION_TIMEOUT = 5000;

/**
 * The amount of time, in minutes, before a subscription
 * channel is considered dead, and we delete it.
 * @type {Number}
 */
var INACTIVE_TIME = 1;

/**
 * The maximum value for a Notification's ID. After that,
 * the ID will be 1 again.
 * @type {Number}
 */
var MAX_NOTIFICATION_ID = 1000000000;

var SubscriptionChannel = function SubscriptionChannel(notificationsQueueSize){
    this._subscriptions = {};
    this._notifications = [];
    // How many notifications at the start of the queue the client has received
    this._deliveredCount = 0;
    this._waiting = [];
    this._notificationsQueueSize = notificationsQueueSize;
    this._lastSubscriptionId = 1;
    this._lastNotificationId = 1;
    this._notificationsLost = false;
    this._lastActivity = new Date();
}

SubscriptionChannel.prototype = {
    isActive: function (){
        return ((new Date().getTime()) - this._lastActivity.getTime()) < INACTIVE_TIME * 1000 * 60;
    },
    registerSubscription: function (woopsaObject, propertyLink, monitorInterval, publishInterval){
        var newSubscription = new Subscription(
            this._lastSubscriptionId, 
            woopsaObject, 
            propertyLink, 
            monitorInterval, 
            publishInterval, 
            this.onPublish.bind(this)
        );
        this._subscriptions[this._lastSubscriptionId] = newSubscription;
        return this._lastSubscriptionId++;
    },
    unregisterSubscription: function (subscriptionId){
        if ( typeof this._subscriptions[subscriptionId] !== 'undefined' ){
            this._subscriptions[subscriptionId].dispose();
            delete this._subscriptions[subscriptionId];
            var isOther = function (notification){
                return notification.SubscriptionId !== subscriptionId;
            };
            this._deliveredCount = this._notifications.slice(0, this._deliveredCount).filter(isOther).length;
            this._notifications = this._notifications.filter(isOther);
            return true;
        }else{
            return false;
        }
    },
    waitNotification: function (lastNotificationId, done){
        this._lastActivity = new Date();
        if ( this._notificationsLost === true && lastNotificationId !== 0 ){
            done(undefined, new exceptions.WoopsaNotificationsLostException("Notifications have been lost because the queue was full. Acknowledge the error by calling WaitNotification with LastNotificationId = 0"));
            return;
        }
        this._notificationsLost = false;
        this.acknowledge(lastNotificationId);
        if ( this._notifications.length !== 0 ){
            done(this.getNotifications());
            return;
        }
        // Nothing is available yet: answer as soon as a notification
        // arrives, or with an empty list after the timeout.
        var waiting = function (){
            clearTimeout(timeoutId);
            this._waiting.splice(this._waiting.indexOf(waiting), 1);
            this._lastActivity = new Date();
            done(this.getNotifications());
        }.bind(this);
        var timeoutId = setTimeout(waiting, DEFAULT_WAIT_NOTIFICATION_TIMEOUT);
        this._waiting.push(waiting);
    },
    finishWaiting: function (){
        this._waiting.slice().forEach(function (waiting){
            waiting();
        });
    },
    onPublish: function (notifications){
        for ( var i in notifications ){
            notifications[i].Id = this._lastNotificationId++;
            if ( this._lastNotificationId > MAX_NOTIFICATION_ID )
                this._lastNotificationId = 1;
            this._notifications.push(notifications[i]);
            if ( this._notifications.length > this._notificationsQueueSize ){
                // If the queue is full, raise the notificationsLost flag
                // and remove the oldest notification in the queue.
                // The WaitNotification method will then throw an exception
                // until the client has acknowledged the loss of notifications
                this._notificationsLost = true;
                this._notifications.splice(0, 1);
                this._deliveredCount = Math.max(0, this._deliveredCount - 1);
            }
        }
        this.finishWaiting();
    },
    // Removes the notifications up to the given one. An id that was never
    // delivered acknowledges nothing, otherwise the client would lose notifications.
    acknowledge: function (lastNotificationId){
        for ( var i = 0; i < this._deliveredCount; i++ ){
            if ( this._notifications[i].Id === lastNotificationId ){
                this._notifications.splice(0, i + 1);
                this._deliveredCount -= i + 1;
                return;
            }
        }
    },
    getNotifications: function (){
        this._deliveredCount = this._notifications.length;
        return this._notifications.slice();
    },
    dispose: function (){
        for ( var i in this._subscriptions ){
            this._subscriptions[i].dispose();
            delete this._subscriptions[i];
        }
        this.finishWaiting();
    }
}

var Subscription = function Subscription(id, woopsaObject, propertyLink, monitorInterval, publishInterval, onPublishCallback){
    var link = woopsaUtils.decodeWoopsaLink(propertyLink);
    if ( link.server !== null ){
        throw new exceptions.WoopsaException("Creating subscriptions on other servers is not supported.");
    }
    this._property = woopsaUtils.getByPath(woopsaObject, link.path);
    if ( typeof this._property === 'undefined' ){
        throw new exceptions.WoopsaNotFoundException("WoopsaElement not found for path " + link.path);
    }

    this._monitorIntervalId = setInterval(monitor.bind(this), monitorInterval*1000);
    this._publishIntervalId = setInterval(publish.bind(this), publishInterval*1000);

    this._notifications = [];
    this._id = id;
    this._onPublishCallback = onPublishCallback;

    var oldValue = undefined;

    function monitor(){
        this._property.read(function (currentValue){
            if ( currentValue != oldValue ){
                oldValue = currentValue;
                this._notifications.push({
                    Value: {
                        Value: currentValue,
                        Type: this._property.getType(),
                        TimeStamp: new Date()
                    },
                    SubscriptionId: this._id
                });
            }
        }.bind(this));
    }

    function publish(){
        if ( this._notifications.length !== 0 ){
            var notificationsList = [];
            for ( var i in this._notifications ){
                notificationsList.push(this._notifications[i]);
            }
            this._notifications = [];
            this._onPublishCallback(notificationsList);
        }
    }
}

Subscription.prototype = {
    dispose: function (){
        clearInterval(this._monitorIntervalId);
        clearInterval(this._publishIntervalId);
    }
}

exports.SubscriptionChannel = SubscriptionChannel;
