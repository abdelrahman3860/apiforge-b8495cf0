const express = require('express');
const cors = require('cors');
const axios = require('axios');
const Joi = require('joi');
const crypto = require('crypto');

const app = express();

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// API Key Authentication
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const key = req.headers['x-api-key'];
  if (process.env.API_KEY && (!key || key !== process.env.API_KEY)) {
    return res.status(401).json({ success: false, error: 'Invalid or missing API key' });
  }
  next();
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ success: true, message: 'API is running' });
});

// Shopify webhook validation helper
function validateShopifyWebhook(req) {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!hmac) return false;
  
  const calculatedHmac = crypto
    .createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET || '')
    .update(req.body, 'utf8')
    .digest('base64');
  
  return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(calculatedHmac));
}

// Schema for Shopify order.created webhook payload
const orderSchema = Joi.object({
  id: Joi.number().required(),
  name: Joi.string().required(),
  total_price: Joi.string().required(),
  currency: Joi.string().required(),
  customer: Joi.object({
    first_name: Joi.string().allow(null),
    last_name: Joi.string().allow(null),
    email: Joi.string().email().allow(null)
  }).required(),
  line_items: Joi.array().items(
    Joi.object({
      name: Joi.string().required(),
      quantity: Joi.number().required(),
      price: Joi.string().required()
    })
  ).required(),
  financial_status: Joi.string().required(),
  created_at: Joi.string().required()
});

// Main webhook endpoint
app.post('/webhook/shopify/order-created', async (req, res) => {
  try {
    // Validate Shopify webhook if secret is configured
    if (process.env.SHOPIFY_WEBHOOK_SECRET && !validateShopifyWebhook(req)) {
      return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
    }

    // Validate payload structure
    const { error, value: order } = orderSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid payload structure', 
        message: error.details[0].message 
      });
    }

    // Format Slack message
    const customerName = order.customer 
      ? `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim()
      : 'Guest';
    
    const lineItemsText = order.line_items
      .slice(0, 5) // Show max 5 items
      .map(item => `• ${item.name} (Qty: ${item.quantity}) - ${order.currency} ${item.price}`)
      .join('\n');
    
    const moreItems = order.line_items.length > 5 
      ? `\n...and ${order.line_items.length - 5} more items` 
      : '';

    const slackMessage = {
      text: `New Shopify Order: ${order.name}`,
      attachments: [{
        color: 'good',
        fields: [
          {
            title: 'Order Details',
            value: `Order #: ${order.name}\nTotal: ${order.currency} ${order.total_price}\nStatus: ${order.financial_status}\nCustomer: ${customerName}`,
            short: true
          },
          {
            title: 'Items',
            value: lineItemsText + moreItems,
            short: false
          }
        ],
        footer: 'Shopify Order',
        ts: Math.floor(new Date(order.created_at).getTime() / 1000)
      }]
    };

    // Send to Slack if webhook URL is configured
    if (!process.env.SLACK_WEBHOOK_URL) {
      return res.status(503).json({ 
        success: false, 
        error: 'Slack webhook not configured',
        message: 'Set SLACK_WEBHOOK_URL environment variable'
      });
    }

    try {
      await axios.post(process.env.SLACK_WEBHOOK_URL, slackMessage);
    } catch (slackError) {
      return res.status(502).json({ 
        success: false, 
        error: 'Failed to send Slack notification',
        message: slackError.message
      });
    }

    res.json({ 
      success: true, 
      data: { 
        orderId: order.id,
        orderName: order.name,
        message: 'Slack notification sent'
      }
    });

  } catch (err) {
    console.error('Webhook processing error:', err);
    res.status(500).json({ 
      success: false, 
      error: 'Internal server error',
      message: err.message
    });
  }
});

// Test endpoint to format payload without sending to Slack
app.post('/webhook/shopify/order-created/test', (req, res) => {
  try {
    const { error, value: order } = orderSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid payload structure', 
        message: error.details[0].message 
      });
    }

    const customerName = order.customer 
      ? `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim()
      : 'Guest';

    const formattedMessage = {
      orderName: order.name,
      customerName,
      total: `${order.currency} ${order.total_price}`,
      status: order.financial_status,
      itemsCount: order.line_items.length,
      formattedSlackMessage: {
        text: `New Shopify Order: ${order.name}`,
        attachments: [{
          color: 'good',
          fields: [
            {
              title: 'Order Details',
              value: `Order #: ${order.name}\nTotal: ${order.currency} ${order.total_price}\nStatus: ${order.financial_status}\nCustomer: ${customerName}`,
              short: true
            },
            {
              title: 'Items',
              value: order.line_items
                .slice(0, 5)
                .map(item => `• ${item.name} (Qty: ${item.quantity}) - ${order.currency} ${item.price}`)
                .join('\n') + (order.line_items.length > 5 ? `\n...and ${order.line_items.length - 5} more items` : ''),
              short: false
            }
          ],
          footer: 'Shopify Order',
          ts: Math.floor(new Date(order.created_at).getTime() / 1000)
        }]
      }
    };

    res.json({ success: true, data: formattedMessage });
  } catch (err) {
    res.status(500).json({ 
      success: false, 
      error: 'Internal server error',
      message: err.message
    });
  }
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ success: false, error: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Global error:', err);
  res.status(500).json({ 
    success: false, 
    error: 'Internal server error',
    message: err.message
  });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});