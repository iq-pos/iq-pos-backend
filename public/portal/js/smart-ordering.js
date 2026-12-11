/**
 * Smart Ordering QR Code Management · Admin Panel
 */
(function () {
  'use strict';

  var user = Portal.initPage('smart-ordering-qr');
  if (!user) return;

  var toast = Portal.toast;

  var businessNameHeading = document.getElementById('business-name-heading');
  var placardBusinessName = document.getElementById('placard-business-name');
  var modeSelect = document.getElementById('mode-select');
  var modeCalloutTitle = document.getElementById('mode-callout-title');
  var modeDescription = document.getElementById('mode-description');
  var qrPlacardMode = document.getElementById('qr-placard-mode');
  var qrImage = document.getElementById('qr-image');
  var qrUrlInput = document.getElementById('qr-url-input');
  var copyUrlBtn = document.getElementById('copy-url-btn');
  var openUrlBtn = document.getElementById('open-url-btn');
  var downloadQrBtn = document.getElementById('download-qr-btn');
  var printQrBtn = document.getElementById('print-qr-btn');

  var currentQRData = null;
  var businessName = user.company_name || 'Karaikudi Hotel';

  if (businessNameHeading) businessNameHeading.textContent = businessName;
  if (placardBusinessName) placardBusinessName.textContent = businessName;

  /**
   * Fetch and display the dynamic QR code for the selected mode
   * @param {string} mode - 'signup' | 'takeaway'
   */
  function loadQRCode(mode) {
    if (qrImage) qrImage.style.opacity = '0.35';
    if (qrUrlInput) qrUrlInput.value = 'Generating QR code…';

    var bizQuery = user.business_id ? '&business_id=' + encodeURIComponent(user.business_id) : '';
    Portal.Api.get('/api/smart-order/qr?mode=' + encodeURIComponent(mode) + bizQuery)
      .then(function (res) {
        currentQRData = res;

        if (res.business_name) {
          businessName = res.business_name;
          if (businessNameHeading) businessNameHeading.textContent = businessName;
          if (placardBusinessName) placardBusinessName.textContent = businessName;
        }

        if (qrImage) {
          qrImage.src = res.qr_data_url;
          qrImage.style.opacity = '1';
        }

        if (qrUrlInput) {
          qrUrlInput.value = res.qr_url;
        }

        var isTakeaway = mode === 'takeaway';
        if (modeCalloutTitle) {
          modeCalloutTitle.textContent = isTakeaway ? 'Takeaway Flow' : 'Sign Up Flow';
        }

        if (modeDescription) {
          modeDescription.textContent = isTakeaway
            ? 'Customers scan this QR code to access the Takeaway ordering screen, select products, customize items, and complete card payment directly without kitchen queue delays.'
            : 'Customers scan this QR code to access the Smart Ordering Sign-Up page, create their personal account credentials, and seamlessly transition into ordering.';
        }

        if (qrPlacardMode) {
          qrPlacardMode.textContent = isTakeaway
            ? 'Takeaway · Order & Pay via Card'
            : 'Sign Up · Customer Registration';
        }
      })
      .catch(function (err) {
        if (qrImage) qrImage.style.opacity = '1';
        if (qrUrlInput) qrUrlInput.value = 'Error generating QR: ' + (err.message || 'Unknown error');
        toast('Failed to load Smart Ordering QR code', 'error');
      });
  }

  // ── Mode Dropdown Change ───────────────────────────────
  if (modeSelect) {
    modeSelect.addEventListener('change', function () {
      loadQRCode(modeSelect.value);
    });
  }

  // ── Copy Target URL ───────────────────────────────────
  if (copyUrlBtn) {
    copyUrlBtn.addEventListener('click', function () {
      if (!qrUrlInput || !qrUrlInput.value || qrUrlInput.value.indexOf('http') !== 0) return;
      navigator.clipboard.writeText(qrUrlInput.value).then(function () {
        var origText = copyUrlBtn.textContent;
        copyUrlBtn.textContent = 'Copied!';
        toast('Smart Ordering URL copied to clipboard.');
        setTimeout(function () {
          copyUrlBtn.textContent = origText;
        }, 1800);
      });
    });
  }

  // ── Open Target URL in New Tab ────────────────────────
  if (openUrlBtn) {
    openUrlBtn.addEventListener('click', function () {
      if (!qrUrlInput || !qrUrlInput.value || qrUrlInput.value.indexOf('http') !== 0) return;
      window.open(qrUrlInput.value, '_blank');
    });
  }

  // ── Download PNG QR Code ──────────────────────────────
  if (downloadQrBtn) {
    downloadQrBtn.addEventListener('click', function () {
      if (!currentQRData || !currentQRData.qr_data_url) {
        toast('QR code is not ready yet.', 'error');
        return;
      }
      var safeName = (businessName || 'Restaurant').replace(/[^a-zA-Z0-9]/g, '-');
      var safeMode = (currentQRData.mode || 'Smart-Ordering').replace(/\s+/g, '-');
      var a = document.createElement('a');
      a.href = currentQRData.qr_data_url;
      a.download = safeName + '-' + safeMode + '-QR.png';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      toast('QR Code PNG downloaded.');
    });
  }

  // ── Print Placard ──────────────────────────────────────
  if (printQrBtn) {
    printQrBtn.addEventListener('click', function () {
      window.print();
    });
  }

  // Initial load with default dropdown value
  loadQRCode(modeSelect ? modeSelect.value : 'signup');

  window.addEventListener('portal:location-change', function () {
    loadQRCode(modeSelect ? modeSelect.value : 'signup');
  });
})();
