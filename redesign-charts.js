/* Chart presentation only: never changes labels, values, filters or aggregation. */
(() => {
  if (!window.Chart) return;
  Chart.register({
    id:'rpPinkPresentation',
    beforeUpdate(chart) {
      const palette=['#C71F78','#4B1535','#F0A9CB','#8D5678','#A3175F'];
      chart.options.color='#716774';
      chart.options.font={...chart.options.font,family:'Outfit, system-ui, sans-serif',size:13};
      for (const scale of Object.values(chart.options.scales || {})) {
        if (scale.ticks) scale.ticks.color='#716774';
        if (scale.grid) scale.grid.color='#EAE2E7';
      }
      chart.data.datasets.forEach((data,i) => {
        const label=String(data.label || '');
        const color=/active|emergen/i.test(label)?'#D32F2F':/resolved|safe/i.test(label)?'#188454':palette[i%palette.length];
        if (['pie','doughnut'].includes(chart.config.type)) {
          data.backgroundColor=(chart.data.labels || []).map((name,j)=>/active|emergen/i.test(name)?'#D32F2F':/resolved|safe/i.test(name)?'#C71F78':palette[j%palette.length]);
          data.borderColor='#FFFFFF';
          data.borderWidth=3;
        } else {
          data.borderColor=color;
          data.backgroundColor=chart.config.type==='line'?color+'22':color;
          if (chart.config.type==='bar') {data.borderRadius=12; data.borderSkipped=false;}
          data.pointBackgroundColor=color;
        }
      });
    }
  });
})();
